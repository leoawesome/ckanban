//! The chats: the list of teammates, one chat's entries (messages, replies and the board's lines, by time) and
//! sending. The messages are the teammate's home chat on the chats' home board (`QuickChats::page_*`).

use std::cell::OnceCell;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::Path;

use ckanban_core::time;
use serde_json::{Map, Value, json};

use super::lines::{self, Reading};
use super::news::{Now, now_from, quote};
use super::others::need_with;
use super::{ChatPage, Fail, Place, tickets::Ais};
use crate::index::view::colleague_waits;
use crate::provider::CLAUDE;
use crate::provider::catalog::provider_setting_keys;
use crate::provider::claude::effort::ClaudeDefaults;
use crate::quickchat::service::fresh::{COMMAND, is_start};
use crate::quickchat::service::page::home_id;
use crate::team::bots::Agent;
use crate::team::people::runs_on_json;
use crate::tickets::run_choice::model_name;
use crate::tickets::sent_ids::{self, Sent};

const PAGE: usize = 30;
const PAGE_MAX: usize = 60;

/// The open tickets a new session is told about at most.
const OPEN_MAX: usize = 30;

/// What a message to a chat answers.
#[derive(Clone, Copy)]
pub(super) enum Answers<'a> {
    /// What stands in the chat, if anything.
    Said,
    /// The saved question with this id, as it was at this `rev`.
    Question(&'a str, u64),
}

/// Where an entry stands: its time, then its rank among entries of the same time. Every entry has its own.
pub(super) type Spot = (f64, String);

/// Entries found going back in a chat: newest first, each with its spot and the row it came from (0: a line).
pub(super) struct Found {
    pub entries: Vec<(Spot, u64, Value)>,
    /// The row the reading began at.
    pub top: u64,
    /// The cursor for what is older; None at the beginning of the chat.
    pub older: Option<String>,
}

fn older(a: &Spot, b: &Spot) -> Ordering {
    a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1))
}

/// `before`: the spot of the oldest entry sent, and the newest row that may still have an older one.
fn cursor(s: &str) -> Option<(Spot, u64)> {
    let mut p = s.splitn(3, '~');
    let ms: f64 = p.next()?.parse().ok()?;
    let row = p.next()?.parse().ok()?;
    Some(((ms, p.next()?.to_string()), row))
}

/// The beginning of a text in one line, for the list. A file's or photo's link stays whole: the page shows its name, and
/// of half a link it would show the address.
fn short(t: &Value) -> String {
    let one = t.as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    let mut cut = one.char_indices().nth(160).map_or(one.len(), |(i, _)| i);
    for (i, _) in one.match_indices("](/api/attachments/") {
        let from = one[..i].rfind('[').unwrap_or(i);
        if let Some(end) = one[i..].find(')').map(|n| i + n + 1).filter(|end| from < cut && cut < *end) {
            cut = end;
        }
    }
    one[..cut].to_string()
}

/// The list's order: the main teammate, those with news or a reply on its way, the other chats, and the ones without a
/// word yet as they came. The newest first in the second and third group.
fn in_order(a: &Value, b: &Value) -> Ordering {
    let group = |c: &Value| match () {
        _ if c["main"] == true => 0,
        _ if c["fresh"].as_u64() > Some(0) || c["running"] == true => 1,
        _ if !c["last"].is_null() => 2,
        _ => 3,
    };
    let when = |c: &Value| c["last"]["at"].as_str().unwrap_or("").to_string();
    group(a).cmp(&group(b)).then_with(|| when(b).cmp(&when(a)))
}

/// When a row was finished, and when its question was asked.
fn times(r: &Value) -> (f64, f64) {
    let done = time::value_ms(r.get("at")).unwrap_or(0.0);
    (done, r["sourceMs"].as_f64().filter(|m| *m > 0.0).unwrap_or(done))
}

/// The spots of a row's reply and of its question (`back` leaves out a question that isn't there).
pub(super) fn spots(row: u64, r: &Value) -> [Spot; 2] {
    let (done, asked) = times(r);
    [(if r["assistant"].is_string() { done } else { asked }, format!("a{row:012}1")), (asked, format!("a{row:012}0"))]
}

fn line_spot(l: &Value) -> Spot {
    (lines::ms(l), format!("b{}", l["uuid"].as_str().unwrap_or("")))
}

/// A fresh start stands after everything of its own millisecond.
fn start_spot(s: &Value) -> Spot {
    (s["ms"].as_f64().unwrap_or(0.0), format!("c{}", s["id"].as_str().unwrap_or("")))
}

/// `ChatPage::newer` on `rows` rows, each read by `row_at`.
fn newer(lines: &Reading, starts: &[Value], rows: u64, row_at: impl Fn(u64) -> Result<Value, Fail>, from: &str, limit: usize) -> Result<(Vec<(Spot, bool)>, u64), Fail> {
    let (start, _) = cursor(from).ok_or((400, "from isn't a place in this chat".to_string()))?;
    let above = |s: &Spot| older(s, &start) != Ordering::Less;
    // Rows are written when they are finished: halving finds the first one finished after `from` in a dozen reads.
    let (mut row, mut end) = (1, rows + 1);
    while row < end {
        let mid = row + (end - row) / 2;
        if times(&row_at(mid)?).0 < start.0 { row = mid + 1 } else { end = mid }
    }
    let mut found: Vec<(Spot, bool)> = Vec::new();
    while row <= rows {
        let r = row_at(row)?;
        // A question asked while an earlier reply was on its way stands above that reply, so one more row is looked at.
        if found.len() >= limit && times(&r).1 > found[limit - 1].0.0 {
            break;
        }
        let [reply, user] = spots(row, &r);
        found.extend([(reply, false), (user, true)].into_iter().filter(|(s, q)| above(s) && (!q || r["user"].is_string())));
        found.sort_by(|a, b| older(&a.0, &b.0));
        row += 1;
    }
    let to = found.get(limit - 1).map_or(f64::INFINITY, |f| f.0.0);
    found.extend(lines.between(start.0, to).filter(|l| lines::is_row(l)).map(line_spot).filter(above).take(limit).map(|s| (s, false)));
    found.extend(starts.iter().map(start_spot).filter(above).map(|s| (s, false)));
    found.sort_by(|a, b| older(&a.0, &b.0));
    found.truncate(limit);
    Ok((found, row.min(rows)))
}

/// `ChatPage::back` on `rows` rows, each read by `row_at`.
#[allow(clippy::too_many_arguments)]
fn back(lines: &Reading, starts: &[Value], bot: &str, rows: u64, row_at: impl Fn(u64) -> Result<Value, Fail>, before: Option<&str>, limit: usize, running: bool) -> Result<Found, Fail> {
    let (end, top) = match before.filter(|b| !b.is_empty()) {
        None => ((f64::INFINITY, String::new()), rows),
        Some(b) => cursor(b).map(|(s, r)| (s, r.min(rows))).ok_or((400, "before isn't a place in this chat".to_string()))?,
    };
    let within = |s: &Spot| older(s, &end) == Ordering::Less;
    // (spot, row it came from, entry). One more than asked tells whether there is anything older.
    let mut found: Vec<(Spot, u64, Value)> = Vec::new();
    let mut row = top;
    // When the row after this one was asked.
    let mut next_asked: Option<f64> = None;
    while row > 0 && found.len() <= limit {
        let r = row_at(row)?;
        let (done, asked) = times(&r);
        let [reply, user] = spots(row, &r);
        let uuid = |k: &str| format!("{bot}-{row}-{k}");
        let answered = r["assistant"].is_string();
        if answered || !(running && row == rows) {
            if within(&reply) {
                let mut e = json!({ "uuid": uuid("reply"), "at": time::iso(reply.0), "kind": "reply", "text": r["assistant"], "tickets": [], "saved": null, "asked": r["sourceMs"] });
                if r["trips"].is_array() {
                    e["visited"] = r["trips"].clone();
                }
                for k in ["steps", "stepsLeft", "said"] {
                    if !r[k].is_null() {
                        e[k] = r[k].clone();
                    }
                }
                if let Some(l) = r["cards"].as_array().filter(|l| !l.is_empty()) {
                    // A card's address is its row and its own id (`cards.rs`).
                    let named = |c: &Value| {
                        let mut c = c.clone();
                        c["uuid"] = format!("{row}.{}", c["uuid"].as_str().unwrap_or("")).into();
                        c
                    };
                    e["cards"] = l.iter().map(named).collect();
                }
                if answered {
                    add_marks(lines, asked, done, |ms| ms <= done, &mut e);
                } else {
                    // Nothing says when it was cut off: what stands before the next question is its own.
                    let end = match next_asked {
                        None if row < rows => times(&row_at(row + 1)?).1,
                        n => n.unwrap_or(f64::INFINITY),
                    };
                    add_marks(lines, asked, end, |ms| ms < end, &mut e);
                    e["incomplete"] = true.into();
                    e["retry"] = if row == rows { r["token"].clone() } else { Value::Null };
                }
                found.push((reply, row, e));
            }
        }
        if r["user"].is_string() && within(&user) {
            let mut e = json!({ "uuid": uuid("user"), "at": time::iso(asked), "kind": "user", "text": r["user"] });
            mark_answered(&mut e, &r);
            found.push((user, row, e));
        }
        next_asked = Some(asked);
        row -= 1;
    }
    // With enough rows, a line older than all of them isn't on this page: no month before theirs is opened.
    let from = if found.len() > limit { found.iter().map(|f| f.0.0).fold(f64::INFINITY, f64::min) } else { f64::NEG_INFINITY };
    for l in lines.newest(from, end.0, limit + 1, |l| lines::is_row(l) && within(&line_spot(l))) {
        if l["what"] == lines::ASKED {
            let e = json!({ "uuid": l["uuid"], "at": l["at"], "kind": lines::ASKED, "from": l["from"], "board": l["board"], "chat": l["chat"], "text": l["text"] });
            found.push((line_spot(l), 0, e));
            continue;
        }
        let mut e = json!({ "uuid": l["uuid"], "at": l["at"], "kind": if l["what"] == "reminder" { "reminder" } else { "news" },
            "what": l["what"], "board": l["board"], "ticketId": l["ticketId"], "title": l["title"], "text": l["text"] });
        if l["actionable"] == true { e["actionable"] = true.into(); }
        found.push((line_spot(l), 0, e));
    }
    for s in starts {
        let e = json!({ "uuid": format!("fresh-{}", s["id"].as_str().unwrap_or("")), "at": time::iso(s["ms"].as_f64().unwrap_or(0.0)), "kind": "fresh", "id": s["id"], "undo": s["undo"] });
        found.push((start_spot(s), 0, e));
    }
    found.retain(|f| within(&f.0));
    found.sort_by(|a, b| older(&b.0, &a.0));
    let more = found.len() > limit;
    found.truncate(limit);
    // The rows still to read: the oldest one sent (its question may not be), or the one below what was read.
    let next = found.iter().filter(|f| f.1 > 0).map(|f| f.1).min().unwrap_or(top);
    let cut = found.last().filter(|_| more).map(|f| format!("{}~{next}~{}", f.0.0, f.0.1));
    Ok(Found { entries: found, top, older: cut })
}

/// A message that answers a saved question says which one. A form's answers name their questions themselves.
fn mark_answered(e: &mut Value, from: &Value) {
    if from["answered"]["form"] == true {
        e["form"] = true.into();
        return;
    }
    if let Some(t) = from["answered"]["title"].as_str() {
        e["answered"] = t.into();
    }
}

/// What a reply handed out and saved: the lines from its question on, while `its` says their time is in the reply;
/// `to` is its end.
fn add_marks(lines: &Reading, from: f64, to: f64, its: impl Fn(f64) -> bool, e: &mut Value) {
    for l in lines.between(from, to).take_while(|l| its(lines::ms(l))) {
        match l["what"].as_str() {
            Some("handed") => {
                let t = json!({ "board": l["board"], "ticketId": l["ticketId"], "title": l["title"] });
                let list = e["tickets"].as_array_mut().expect("made above");
                if !list.contains(&t) {
                    list.push(t);
                }
            }
            Some("saved") => {
                let text = l["text"].as_str().unwrap_or("");
                e["saved"] = e["saved"].as_str().map_or(text.to_string(), |s| format!("{s}\n{text}")).into();
            }
            _ => {}
        }
    }
}

/// A board some chat works on, with what its Claude would run on when nobody names a model (read when asked).
struct OnBoard {
    profile: Map<String, Value>,
    claude: OnceCell<Option<String>>,
}

impl OnBoard {
    fn of(profile: Map<String, Value>) -> OnBoard {
        OnBoard { profile, claude: OnceCell::new() }
    }
}

fn board_json(slug: &str, profile: &Map<String, Value>) -> Value {
    json!({ "slug": slug, "name": profile.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or(slug) })
}

impl ChatPage {
    pub(crate) fn place(&self, bot: &str) -> Result<Place, Fail> {
        let (_, home) = self.settings().map_err(|e| (500, e))?;
        let home = home.ok_or((404, "There is no teammate yet".to_string()))?.0;
        let known = self.d.chats.page_bots().map_err(|e| (500, e.to_string()))?.0.iter().any(|b| b.id == bot);
        // A teammate that was deleted keeps its chat to read.
        if !known && self.d.chats.page_rows(&home, bot) == 0 {
            return Err((404, "no such teammate".into()));
        }
        Ok(Place { home, bot: bot.to_string() })
    }

    /// `view` without what was said last, for a caller that isn't the user: a chat's words are the user's alone.
    pub fn hide_words(v: &mut Value) {
        for c in v["chats"].as_array_mut().into_iter().flatten() {
            c["last"] = Value::Null;
        }
    }

    /// `GET /api/chat-page` (blocking).
    pub fn view(&self) -> Result<Value, Fail> {
        let (on, home) = self.settings().map_err(|e| (500, e))?;
        let mut chats: Vec<Value> = Vec::new();
        if let (true, Some((home, _))) = (on, &home) {
            // The board's own models can't be read: everybody stays in the list, with the shared ones.
            let (mut bots, main) = self.d.chats.page_bots_on(home).or_else(|_| self.d.chats.page_bots()).map_err(|e| (500, e.to_string()))?;
            let main = self.main_of(&bots, main);
            // As the Team page has them, for those nobody has talked to yet.
            bots.sort_by(|a, b| a.profile.name.cmp(&b.profile.name));
            let (ais, seen) = (self.ais(), self.files.load("seen.json").unwrap_or_default());
            // Two folder listings say who has a chat: nothing is read for the others.
            let (written, told) = (self.d.chats.page_written(home), self.lines.chats(home));
            // Small settings files, read once per board and the second only when a teammate names no model.
            let own = OnBoard::of(self.d.chats.profile(home).unwrap_or_default());
            let mut elsewhere: HashMap<String, OnBoard> = HashMap::new();
            // What a chat runs on, in the order its reply takes it: the teammate's model, the board's it works on, the AI's usual one.
            let runs_on = |a: &Agent, on: &OnBoard| {
                let board = &on.profile;
                let own = a.model.as_deref().filter(|m| !m.is_empty());
                let of_board = || board.get(provider_setting_keys(&a.provider).0).and_then(Value::as_str).filter(|m| !m.is_empty()).map(str::to_string);
                let usual = || if a.provider == CLAUDE { on.claude.get_or_init(|| ClaudeDefaults::read(&Default::default(), board.get("path").and_then(Value::as_str).map(Path::new)).usual_model()).clone() } else { ais.iter().find(|i| i.id == a.provider)?.default_model().map(|m| m.id.clone()) };
                let model = own.map(str::to_string).or_else(of_board).or_else(usual);
                let mut v = runs_on_json(&ais, &a.provider, model.as_deref(), a.effort.as_deref());
                if let Some(m) = model.filter(|_| own.is_none()) {
                    // Claude Code names its usual model by the full id: said as the ticket page says it, "Opus 5.6".
                    if a.provider == CLAUDE {
                        v["modelLabel"] = format!("Claude {}", model_name(CLAUDE, &m, &ais)).into();
                    }
                    v["modelDefault"] = true.into();
                }
                v
            };
            for b in &bots {
                let at = Place { home: home.clone(), bot: b.id.clone() };
                let quiet = !written.contains(&b.id) && !told.contains(&b.id);
                let (last, fresh) = if quiet { (Value::Null, 0) } else { (self.last(&at), self.fresh(&at, &seen)) };
                let at_home = self.d.chats.home_board(&b.id);
                let (runs, home_board) = match &at_home {
                    Some((slug, profile)) if slug != home => {
                        let on = elsewhere.entry(slug.clone()).or_insert_with(|| OnBoard::of(profile.clone()));
                        (runs_on(&self.d.chats.page_agent(&b.id, slug).unwrap_or_else(|| b.profile.agent.clone()), on), board_json(slug, profile))
                    }
                    Some((slug, profile)) => (runs_on(&b.profile.agent, &own), board_json(slug, profile)),
                    None => (runs_on(&b.profile.agent, &own), Value::Null),
                };
                chats.push(json!({
                    "bot": b.id, "handle": b.profile.name, "label": b.profile.label, "does": b.profile.does, "main": main.as_ref() == Some(&b.id),
                    "running": self.d.chats.is_running(home, &home_id(&b.id)),
                    "last": last, "fresh": fresh, "seenAt": seen[home][&b.id].as_f64().map(time::iso), "runsOn": runs, "homeBoard": home_board,
                }));
            }
            chats.sort_by(in_order);
        }
        let fresh: u64 = chats.iter().filter_map(|c| c["fresh"].as_u64()).sum();
        Ok(json!({ "on": on, "home": home.as_ref().map(|h| &h.0), "homeName": home.as_ref().map(|h| &h.1), "chats": chats, "fresh": fresh }))
    }

    /// The newest thing in a chat, for the list: `{at, from: "you"|"teammate"|"board", text}`; a line about a ticket also
    /// has its `board` and `ticketId`, so the page can say how that ticket is now.
    fn last(&self, at: &Place) -> Value {
        let n = self.d.chats.page_rows(&at.home, &at.bot);
        if let Some(q) = self.d.chats.page_queue(&at.home, &at.bot).into_iter().rfind(|q| !is_start(q)) {
            return json!({ "at": q["at"], "from": "you", "text": short(&q["text"]) });
        }
        let row = (n > 0).then(|| self.d.chats.page_row(&at.home, &at.bot, n).ok()).flatten();
        let said = row.map(|r| {
            let from = if r["assistant"].is_string() { "teammate" } else { "you" };
            let mut text = short(if from == "you" { &r["user"] } else { &r["assistant"] });
            // A reply of cards alone.
            if let Some(c) = r["cards"].as_array().and_then(|l| l.last()).filter(|_| text.is_empty()) {
                let mut named = super::cards::named(c);
                named[..1].make_ascii_uppercase();
                text = named;
            }
            json!({ "at": r["at"], "from": from, "text": text })
        });
        let line = self.lines.newest(at, 1, lines::news_still_here()).pop();
        match (said, line) {
            (s, Some(l)) if s.as_ref().is_none_or(|s| l["at"].as_str() > s["at"].as_str()) => {
                let words = if l["what"] == "reminder" { &Value::String(crate::helper::reminders::plain(l["text"].as_str().unwrap_or(""))) } else { &l["title"] };
                let mut v = json!({ "at": l["at"], "from": "board", "what": l["what"], "text": short(words) });
                if l["ticketId"].is_string() {
                    v["board"] = l["board"].clone();
                    v["ticketId"] = l["ticketId"].clone();
                }
                v
            }
            (s, _) => s.unwrap_or(Value::Null),
        }
    }

    /// Whether the question of an `asks` line still waits for the user. One that was settled, by whoever, is history.
    fn still_asks(&self, l: &Value) -> bool {
        let (Some(board), Some(id), Some(key)) = (l["board"].as_str(), l["ticketId"].as_str(), l["key"].as_str()) else { return true };
        let handed = self.record().is_ok_and(|r| r.contains_key(&(board.to_string(), id.to_string())));
        let Some(x) = self.seen_now(board, id) else { return false };
        match if handed { now_from(&x) } else { need_with(&x, colleague_waits(board, id).as_ref()) } {
            // Out of sight for now (snoozed, a run beside the open form).
            Now::Keep => true,
            Now::Tell { state, what: "asks", .. } => key.contains(&format!(":{state}@")),
            _ => false,
        }
    }

    /// The board's lines the user hasn't seen: those after the time in `seen.json`, without a question that is settled.
    fn fresh(&self, at: &Place, seen: &Value) -> usize {
        let from = seen[&at.home][&at.bot].as_f64().unwrap_or(0.0);
        let here = lines::news_still_here();
        self.lines.since(at, from).iter().rev().filter(|l| here(l) && lines::ms(l) > from && (l["what"] != "asks" || self.still_asks(l))).count()
    }

    /// `POST .../seen`: the user has the chat in front of them.
    pub fn seen(&self, at: &Place) -> Result<Value, Fail> {
        {
            let _l = self.lock.lock();
            let mut v = self.object("seen.json")?;
            if !v[&at.home].is_object() {
                v[&at.home] = json!({});
            }
            v[&at.home][&at.bot] = json!(time::now_ms());
            self.files.save("seen.json", &v).map_err(|e| (500, e))?;
        }
        self.emit(Some(&at.bot));
        Ok(json!({ "ok": true }))
    }

    /// `PUT` and `DELETE /api/chat-page/chats/:bot`, for a page from before every teammate was in the list: it is noted
    /// as before (`added`), and changes the list no more.
    pub fn list_chat(&self, at: &Place, on: bool) -> Result<Value, Fail> {
        {
            let _l = self.lock.lock();
            let mut v = self.object("settings.json")?;
            let mut l = v["added"].as_array().cloned().unwrap_or_default();
            l.retain(|b| b.as_str() != Some(&at.bot));
            if on {
                l.push(at.bot.clone().into());
            }
            v["added"] = Value::Array(l);
            self.files.save("settings.json", &v).map_err(|e| (500, e))?;
        }
        self.emit(None);
        self.view()
    }

    /// `GET /api/chat-page/chats/:bot?before=&limit=` (blocking): the newest entries before `before`, oldest first.
    /// `looks`: not the user, so an open form isn't put back among the questions here.
    pub fn read(&self, at: &Place, before: Option<&str>, limit: Option<usize>, looks: bool) -> Result<Value, Fail> {
        let chat = self.d.chats.page_view(&at.home, &at.bot);
        // A wake answers no question: one that was cut off before it keeps its row and its Retry.
        let running = chat.as_ref().is_some_and(|c| c["running"] == true) && self.d.chats.page_waking(&at.home, &at.bot).is_none();
        let found = self.back(&self.lines.reading(at), at, before, limit.unwrap_or(PAGE).clamp(1, PAGE_MAX), running)?;
        let mut entries: Vec<Value> = found.entries.into_iter().rev().map(|f| f.2).collect();
        // What waits its turn comes after everything else, also after a line written since: it is answered last.
        if before.is_none_or(str::is_empty) {
            for q in self.d.chats.page_queue(&at.home, &at.bot) {
                if is_start(&q) {
                    if q["fresh"] == true {
                        entries.push(json!({ "uuid": format!("fresh-{}", q["id"].as_str().unwrap_or("")), "at": q["at"], "kind": "fresh", "id": q["id"], "undo": false, "queued": true }));
                    }
                    continue;
                }
                let mut e = json!({ "uuid": format!("{}-{}", at.bot, q["id"].as_str().unwrap_or("")), "at": q["at"], "kind": "user", "text": q["text"], "queued": true });
                mark_answered(&mut e, &q);
                entries.push(e);
            }
        }
        for e in entries.iter_mut().filter(|e| e["actionable"] == true) {
            let id = e["uuid"].as_str().unwrap_or("");
            match self.reminder_state(at, id) {
                Ok(state) => e["reminder"] = state,
                Err((_, error)) => eprintln!("[chat] reminder {id}: {error}"),
            }
        }
        self.mark_asked(&mut entries);
        if !looks && before.is_none_or(str::is_empty) {
            self.forms_waiting(at);
        }
        self.mark_forms(at, &mut entries, looks);
        let tickets = self.named_in(&entries);
        let line = self.d.chats.page_starts(&at.home, &at.bot).pop().map(|s| json!({ "id": s["id"], "at": time::iso(s["ms"].as_f64().unwrap_or(0.0)), "undo": s["undo"] }));
        Ok(json!({ "bot": at.bot, "home": at.home, "chat": chat, "entries": entries, "older": found.older, "tickets": tickets, "trips": self.trips(at), "line": line, "sends": self.d.chats.page_sends(&at.home, &at.bot) }))
    }

    /// Reads back from `before` (none: the newest) until it has `limit` entries. `running`: the last question has a
    /// reply on its way. `lines`: this request's reader, the same one for all its pages.
    pub(super) fn back(&self, lines: &Reading, at: &Place, before: Option<&str>, limit: usize, running: bool) -> Result<Found, Fail> {
        let rows = self.d.chats.page_rows(&at.home, &at.bot);
        let row_at = |n: u64| self.d.chats.page_row(&at.home, &at.bot, n).map_err(|e| (500, e.to_string()));
        back(lines, &self.d.chats.page_starts(&at.home, &at.bot), &at.bot, rows, row_at, before, limit, running)
    }

    /// The places of the last `limit` entries that a reading which goes on from `from` has passed (the one `from` names is
    /// the first of them), oldest first, each with whether it is a question; and a row
    /// that `back` can start at to read from any of them.
    pub(super) fn newer(&self, lines: &Reading, at: &Place, from: &str, limit: usize) -> Result<(Vec<(Spot, bool)>, u64), Fail> {
        let row_at = |n: u64| self.d.chats.page_row(&at.home, &at.bot, n).map_err(|e| (500, e.to_string()));
        newer(lines, &self.d.chats.page_starts(&at.home, &at.bot), self.d.chats.page_rows(&at.home, &at.bot), row_at, from, limit)
    }

    /// The open tickets this chat handed out, for a session that starts anew, last changed first; "" for none.
    pub fn open_text(&self, home: &str, bot: &str) -> String {
        if self.home().as_deref() != Some(home) {
            return String::new();
        }
        let mut open: Vec<(String, String, String)> = Vec::new();
        for ((board, id), who) in self.handed() {
            if who != bot {
                continue;
            }
            if let Some(t) = self.d.core.index.list(&board).get(&id).filter(|t| t.status != "done") {
                open.push((t.s("updatedAt").unwrap_or("").to_string(), board, id));
            }
        }
        open.sort_by(|a, b| b.cmp(a));
        let bots = self.d.chats.page_bots().map(|b| b.0).unwrap_or_default();
        let handle = |id: &str| bots.iter().find(|b| b.id == id).map_or(id.to_string(), |b| b.profile.name.clone());
        let mut out: Vec<String> = open
            .iter()
            .take(OPEN_MAX)
            .map(|(_, board, id)| {
                let t = self.ticket(board, id);
                let ask = t["ask"].as_str().map(|a| format!(": {}", quote(a))).unwrap_or_default();
                format!("- {id} on board {board} [{}] {}, @{}{ask}", t["state"].as_str().unwrap_or(""), quote(t["title"].as_str().unwrap_or("")), handle(t["who"].as_str().unwrap_or("")))
            })
            .collect();
        if open.len() > OPEN_MAX {
            out.push(format!("...and {} more", open.len() - OPEN_MAX));
        }
        out.join("\n")
    }

    /// The tickets these entries name, each as it is now: `{"<board>/<id>": ticket}`.
    fn named_in(&self, entries: &[Value]) -> Value {
        let (mut out, ais) = (Map::new(), Ais::new());
        for t in entries.iter().flat_map(|e| std::iter::once(e).chain(e["tickets"].as_array().into_iter().flatten())) {
            if let (Some(b), Some(id)) = (t["board"].as_str(), t["ticketId"].as_str()) {
                out.entry(format!("{b}/{id}")).or_insert_with(|| self.ticket_with(b, id, &ais));
            }
        }
        Value::Object(out)
    }

    /// `POST .../messages` `{text, typed, answers?, requestId?}` or `{retry}`: 202 with the chat, or `{accountBlock}`. A
    /// message whose `requestId` went in before does nothing: the chat with `sentBefore`. (A retry's token works once.)
    pub fn send(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        self.send_for(at, body, Answers::Said)
    }

    /// `send`, also for an answer to a saved question. The question is taken before the message goes and closed once it is in.
    pub(super) fn send_for(&self, at: &Place, body: &Value, to: Answers) -> Result<Value, Fail> {
        let from_list = matches!(to, Answers::Question(..));
        let retry = !from_list && body["retry"].is_string();
        // `/clear` alone is no message to the teammate, whichever page sent it.
        if !retry && !from_list && body["text"].as_str().is_some_and(|t| t.trim() == COMMAND) {
            self.start_afresh(at)?;
            return Ok(self.d.chats.page_view(&at.home, &at.bot).unwrap_or(json!({})));
        }
        let ids = self.d.chats.sent_ids_path(&at.home, &home_id(&at.bot));
        // Before anything else: a repeat of an answer that went in is that, and not one that came too late.
        let sent = match sent_ids::claim(ids, body["requestId"].as_str().filter(|_| !retry)) {
            Sent::New(claim) => claim,
            Sent::Before(before) => {
                let mut v = self.d.chats.page_view(&at.home, &at.bot).unwrap_or(json!({}));
                before.mark(&mut v);
                return Ok(v);
            }
            Sent::Busy => return Err((503, sent_ids::BUSY.into())),
        };
        let taken = match to {
            Answers::Question(id, rev) => Some(self.take_question(id, rev, body["requestId"].as_str(), body["text"].as_str().unwrap_or(""))?),
            Answers::Said if !retry && body["answers"].is_string() => self.take_tapped(at, &body["answers"], body["text"].as_str().unwrap_or(""))?,
            Answers::Said => None,
        };
        let m = if retry { json!({ "retry": body["retry"] }) } else {
            json!({ "text": body["text"], "typed": body["typed"], "answers": if from_list { &Value::Null } else { &body["answers"] }, "question": taken.as_ref().map(|t| &t.shown) })
        };
        let r = self.d.chats.page_send(&at.home, &at.bot, m);
        if let Some(t) = &taken {
            if r.as_ref().is_ok_and(|v| !(v["accountBlock"].is_object() && v["id"].is_null())) { self.went(t) } else { self.stayed(t) }
            self.emit(Some(&at.bot));
        }
        let mut v = r.map_err(|e| (409, e.to_string()))?;
        if v["accountBlock"].is_object() && v["id"].is_null() {
            // Nothing went in, so the id stays free. The page asks whether the sign-in is newer than this.
            v["accountBlock"]["at"] = time::iso(time::now_ms()).into();
        } else {
            sent.accepted(None);
            if !retry && !from_list {
                if let Err((_, e)) = self.form_replied(at) {
                    eprintln!("[board] chat page: the open form of {}: {e}", at.bot);
                }
                self.wrote_instead(at);
            }
        }
        Ok(v)
    }

    /// `PUT .../queued/:id` `{text}` and `DELETE`: a message that waits its turn is changed or taken back: `{text}`, as it was.
    pub fn change_waiting(&self, at: &Place, id: &str, body: Option<&Value>) -> Result<Value, Fail> {
        let text = match body {
            Some(b) => Some(b["text"].as_str().ok_or((400, "text is required".to_string()))?),
            None => None,
        };
        let was = self.d.chats.page_waiting(&at.home, &at.bot, id, text)?;
        self.emit(Some(&at.bot));
        Ok(json!({ "text": was }))
    }

    /// `POST .../fresh`: `{done: "now" | "waits" | "nothing", id?}`.
    pub fn start_afresh(&self, at: &Place) -> Result<Value, Fail> {
        // Before the chats' lock is taken: opens the newest month, and an older one only while none had a row.
        let news = self.lines.newest(at, 1, lines::is_row).first().map_or(0.0, lines::ms);
        let v = self.d.chats.page_fresh(&at.home, &at.bot, news).map_err(|e| (e.status, e.message))?;
        self.emit(Some(&at.bot));
        Ok(v)
    }

    /// `POST .../fresh/undo` `{id}`: `{done: "now" | "waits"}`.
    pub fn undo_afresh(&self, at: &Place, body: &Value) -> Result<Value, Fail> {
        let v = self.d.chats.page_fresh_undo(&at.home, &at.bot, body["id"].as_str().unwrap_or("")).map_err(|e| (e.status, e.message))?;
        self.emit(Some(&at.bot));
        Ok(json!({ "done": v["done"] }))
    }

    /// `POST .../stop` `{reply?}`: `stopped` false when another reply than the named one runs, or none.
    pub fn stop(&self, at: &Place, body: &Value) -> Value {
        json!({ "ok": true, "stopped": self.d.chats.page_stop(&at.home, &at.bot, body["reply"].as_str()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chatpage::lines::{Lines, READS};

    /// 12 replies a month from October to December, each with its ticket, a kept line and a line of news.
    fn months_of_replies(dir: &Path) -> (Lines, Place, Vec<Value>) {
        let at = Place { home: "one".into(), bot: "pip".into() };
        let folder = dir.join("chat-page/one/pip");
        std::fs::create_dir_all(&folder).unwrap();
        let mut rows = Vec::new();
        for m in 10..=12 {
            let mut text = String::new();
            for i in 0..12 {
                let ms = time::parse_date(&format!("2026-{m}-{:02}T08:00:00.000Z", i * 2 + 1)).unwrap();
                rows.push(json!({ "at": time::iso(ms + 9000.0), "sourceMs": ms, "user": "Bake", "assistant": "Started." }));
                for (after, what) in [(7000.0, "handed"), (8000.0, "saved"), (3_600_000.0, "done")] {
                    text += &format!("{}\n", json!({ "uuid": format!("{m}-{i}-{what}"), "ms": ms + after, "at": time::iso(ms + after), "what": what, "board": "one", "ticketId": format!("t_{m}_{i}"), "title": "Cake", "text": format!("{m}/{i}") }));
                }
            }
            std::fs::write(folder.join(format!("2026-{m}.jsonl")), text).unwrap();
        }
        (Lines::new(dir), at, rows)
    }

    #[test]
    fn a_request_reads_a_month_of_lines_once_and_only_the_months_of_its_page() {
        let d = tempfile::tempdir().unwrap();
        let (lines, at, rows) = months_of_replies(d.path());
        let row_at = |n: u64| Ok(rows[n as usize - 1].clone());
        // 30 replies with their questions and news: all three months.
        READS.take();
        let page = back(&lines.reading(&at), &[], &at.bot, 36, row_at, None, 90, false).unwrap();
        let replies: Vec<&Value> = page.entries.iter().map(|f| &f.2).filter(|e| e["kind"] == "reply").collect();
        assert_eq!(replies.len(), 30);
        assert!(replies.iter().all(|e| e["tickets"].as_array().unwrap().len() == 1 && e["saved"].is_string()));
        assert_eq!(READS.take(), ["2026-12", "2026-11", "2026-10"]);
        // Page after page of one request, as the search reads: still once a month, and a page opens no other month.
        let (reader, mut next, mut news) = (lines.reading(&at), None, 0);
        for months in [&["2026-12"][..], &["2026-11"], &[], &["2026-10"], &[], &[]] {
            let page = back(&reader, &[], &at.bot, 36, row_at, next.as_deref(), 20, false).unwrap();
            news += page.entries.iter().filter(|f| f.2["kind"] == "news").count();
            assert_eq!(READS.take(), months);
            next = page.older;
        }
        assert_eq!((next, news), (None, 36));
    }

    #[test]
    fn the_last_words_never_end_inside_a_files_link() {
        let link = |name: &str| format!("[{name}](/api/attachments/{}.pdf)", "a1".repeat(16));
        let said = |t: &str| short(&json!(t));
        let two = format!("Here are both files again.\n\n{}\n\n{}\n\nAnything else?", link("prices.csv"), link("price list é.pdf"));
        assert_eq!(said(&two), format!("Here are both files again. {} {}", link("prices.csv"), link("price list é.pdf")));
        assert_eq!(said(&"é".repeat(200)), "é".repeat(160));
        assert_eq!(said(&format!("{} {}", "x".repeat(159), link("a"))), format!("{} ", "x".repeat(159)));
        assert_eq!(said(&format!("{}[broken](/api/attachments/1", "x".repeat(150))).chars().count(), 160);
        assert_eq!(said("Hi\nthere"), "Hi there");
    }

    #[test]
    fn what_a_search_passed_before_it_goes_on_costs_a_few_reads() {
        let d = tempfile::tempdir().unwrap();
        let (lines, at, rows) = months_of_replies(d.path());
        let read = std::cell::Cell::new(0);
        let row_at = |n: u64| {
            read.set(read.get() + 1);
            Ok(rows[n as usize - 1].clone())
        };
        let all = back(&lines.reading(&at), &[], &at.bot, 36, &row_at, None, 200, false).unwrap().entries;
        for (i, (spot, _, _)) in all.iter().enumerate() {
            read.set(0);
            READS.take();
            let (got, top) = newer(&lines.reading(&at), &[], 36, &row_at, &format!("{}~36~{}", spot.0, spot.1), 5).unwrap();
            let want: Vec<(&Spot, bool)> = all[..=i].iter().rev().take(5).map(|(s, _, e)| (s, e["kind"] == "user")).collect();
            assert_eq!(got.iter().map(|(s, q)| (s, *q)).collect::<Vec<_>>(), want);
            assert!(top <= 36 && read.get() <= 12 && READS.take().len() <= 2, "{i}: {} rows", read.get());
        }
    }

    #[test]
    fn the_main_one_then_news_and_replies_then_chats_then_the_quiet_ones_as_they_came() {
        let c = |bot: &str, main: bool, fresh: u64, running: bool, at: Option<&str>| json!({ "bot": bot, "main": main, "fresh": fresh, "running": running, "last": at.map(|a| json!({ "at": a })) });
        let mut l = vec![
            c("ada", false, 0, false, None),
            c("bo", false, 0, false, Some("2026-12-03")),
            c("cy", false, 1, false, Some("2026-12-01")),
            c("di", false, 0, false, None),
            c("ed", false, 0, true, Some("2026-12-02")),
            c("flo", false, 0, false, Some("2026-12-04")),
            c("pip", true, 0, false, None),
        ];
        l.sort_by(in_order);
        assert_eq!(l.iter().map(|c| c["bot"].as_str().unwrap()).collect::<Vec<_>>(), ["pip", "ed", "cy", "flo", "bo", "ada", "di"]);
    }
}

//! Send cards: a message an AI has ready for someone else, which the user sends, changes or turns down
//! (`offer_message`). The AI sends the message itself; the board only keeps what was approved.
//!
//! - `sendCards` on a ticket: its cards, oldest first. A hidden task's card is on its main ticket, whose chat the user
//!   sees, with the task's id in `from`: the yes goes to that task.
//! - `sent-messages.jsonl` (data folder root): every message that went out, one line each, all boards. It keeps
//!   growing, so it is only appended to and read from its end, a page at a time.
//! - `always-ok.json` (data folder root): what goes out without asking. A handful of lines the user added one by one.
//!
//! A card's states: `waiting` (for the user), `counting` (Send was pressed, Undo until `goAt`), `approved` (the AI has
//! its yes; `given` once the yes was handed over), `sent`, `failed`, `dismissed` (Not now) and `withdrawn`. `version`
//! goes up with every change of what would be sent; a tap names the version it saw, so an old alert or a second tap
//! does nothing. Every change is made under the board's write lock (`Tickets::update_with`).
//!
//! `approvedText` is the text of the last yes. It stays while the AI changes the card, so `check` can stop a Slack
//! message that says something else until the approved one is sent or the card is closed.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

use ckanban_core::datafile::{formats, write_json};
use ckanban_core::time::{iso, parse_date};
use serde_json::{Map, Value, json};

use super::files;
use super::writer::{Refusal, Tickets, bad, now};
use crate::index::ticket::Tk;

/// How long Undo works after Send.
pub const UNDO_MS: f64 = 10_000.0;
/// The longest message a card holds.
pub const MAX_TEXT: usize = 20_000;
/// Cards that are over (sent, turned down, withdrawn) a ticket keeps, the newest; the record keeps every sent one.
const MAX_CLOSED: usize = 30;
/// Rows of the record in one answer.
pub const PAGE: usize = 30;
const MAX_PAGE: usize = 100;

type Card = Map<String, Value>;

/// One change of the record or the Always OK list at a time.
static RECORD: Mutex<()> = Mutex::new(());
static RULES: Mutex<()> = Mutex::new(());

fn st<'a>(c: &'a Card, k: &str) -> &'a str {
    c.get(k).and_then(Value::as_str).unwrap_or("")
}

fn is(c: &Card, k: &str) -> bool {
    ckanban_core::jsnum::truthy(c.get(k))
}

fn version(c: &Card) -> u64 {
    c.get("version").and_then(Value::as_u64).unwrap_or(1)
}

/// A ticket's cards.
pub fn cards(t: &Map<String, Value>) -> Vec<&Card> {
    t.get("sendCards").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_object).collect()).unwrap_or_default()
}

fn closed(c: &Card) -> bool {
    matches!(st(c, "state"), "sent" | "dismissed" | "withdrawn")
}

/// The card waits for the user: to send, or to try again after it failed.
pub fn asks(c: &Card) -> bool {
    matches!(st(c, "state"), "waiting" | "failed")
}

/// The AI got the yes, its run is over, and it never said whether the message went out (`mark_unsure`).
pub fn unsure(c: &Card) -> bool {
    st(c, "state") == "approved" && is(c, "unsure")
}

/// The AI has its yes and hasn't said what became of the message.
pub fn unreported(c: &Card) -> bool {
    st(c, "state") == "approved" && !st(c, "given").is_empty() && !is(c, "unsure")
}

/// Send was pressed and the AI doesn't have its yes yet: nothing for the user to do in these seconds.
pub fn on_its_way(t: &Map<String, Value>) -> bool {
    cards(t).iter().any(|c| st(c, "state") == "counting" || (st(c, "state") == "approved" && st(c, "given").is_empty()))
}

/// The user's yes was not handed to the AI yet.
pub fn undelivered(c: &Card) -> bool {
    st(c, "state") == "approved" && st(c, "given").is_empty()
}

/// The ticket whose AI sends this card's message: the hidden task that offered it, else the ticket itself.
pub fn sender<'a>(c: &'a Card, host: &'a str) -> &'a str {
    if st(c, "from").is_empty() { host } else { st(c, "from") }
}

/// What the ticket's cards ask of the user, as its badge's words; `running`: the ticket's run is going.
pub fn waiting_label(t: &Map<String, Value>, running: bool) -> Option<String> {
    let list = cards(t);
    let waiting: Vec<&&Card> = list.iter().filter(|c| st(c, "state") == "waiting").collect();
    match waiting.as_slice() {
        [] => {}
        [one] => return Some(format!("Send to {}?", crate::index::text::clip(st(one, "to"), 40))),
        many => return Some(format!("Send {} messages?", many.len())),
    }
    if list.iter().any(|c| st(c, "state") == "failed") {
        return Some("A message was not sent".into());
    }
    (!running && list.iter().any(|c| unsure(c))).then(|| "Check if a message went out".into())
}

/// When the newest of the cards that ask was made or changed.
pub fn asked_at(t: &Map<String, Value>) -> String {
    cards(t).iter().filter(|c| asks(c)).flat_map(|c| ["at", "askedAt", "approvedAt"].map(|k| st(c, k))).max().unwrap_or("").to_string()
}

/// "To Mei Ling on WhatsApp: Hi Mei Ling, …": the card the user is asked about, as the board's card says it
/// (`namedCard` in `web/src/features/board/needMe.ts`: change both).
pub fn first_line(t: &Map<String, Value>) -> Option<String> {
    let list = cards(t);
    let c = ["waiting", "failed", "approved"].iter().find_map(|s| list.iter().find(|c| st(c, "state") == *s))?;
    Some(format!("To {} on {}: {}", st(c, "to"), st(c, "where"), st(c, "text")))
}

/// What the waiting cards are, for the user's alert: the same until one is added, changed or answered.
pub fn waiting_key(t: &Map<String, Value>) -> Option<String> {
    let ids: Vec<String> = cards(t).iter().filter(|c| asks(c)).map(|c| alert_key(c)).collect();
    (!ids.is_empty()).then(|| ids.join(","))
}

/// A card on the ticket `host` waits for the user with a message that `own` sends.
pub fn asks_for(t: &Map<String, Value>, host: &str, own: &str) -> bool {
    cards(t).iter().any(|c| asks(c) && sender(c, host) == own)
}

/// One card as it is now, for an alert that went out about it.
pub fn alert_key(c: &Card) -> String {
    let again = if st(c, "state") == "failed" { format!("f{}", c.get("tries").and_then(Value::as_u64).unwrap_or(0)) } else { String::new() };
    format!("{}:{}{again}", st(c, "id"), version(c))
}

/// "Mei Ling on WhatsApp".
pub fn to_where(c: &Card) -> String {
    if st(c, "where").is_empty() { st(c, "to").to_string() } else { format!("{} on {}", st(c, "to"), st(c, "where")) }
}

// ---- Comparing texts ----

/// The text as it is approved: line ends as "\n", nothing around it.
fn tidy(s: &str) -> String {
    s.replace("\r\n", "\n").trim().to_string()
}

/// A sent message read back differs in ways the sender didn't choose: Slack writes links as `<url|words>` and escapes
/// &, < and >, apps drop the marks of bold text and rewrap spaces. Both texts lose those before they are compared.
fn plain(s: &str) -> String {
    static LINK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"<((?:https?://|mailto:)[^|>\s]+)(?:\|([^>]*))?>").expect("link"));
    static MD_LINK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\[([^\]\n]*)\]\(((?:https?://|mailto:)[^)\s]+)\)").expect("link"));
    let s = LINK.replace_all(s, |c: &regex::Captures| match c.get(2) {
        Some(w) if w.as_str() != &c[1] => format!("{} {}", w.as_str(), &c[1]),
        _ => c[1].to_string(),
    });
    let s = MD_LINK.replace_all(&s, |c: &regex::Captures| if c[1] == c[2] { c[1].to_string() } else { format!("{} {}", &c[1], &c[2]) });
    let s = s.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
    let s: String = s.chars().filter(|c| !matches!(c, '*' | '_' | '~' | '`' | '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{2060}' | '\u{feff}')).collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The message in the chat says what was approved.
pub fn same_message(approved: &str, sent: &str) -> bool {
    // Slack's connector adds this line itself.
    static FOOTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\s*sent using (?:<@[^>]*>|@?claude)$").expect("footer"));
    let (a, s) = (plain(approved), plain(sent));
    a == s || a == FOOTER.replace(&s, "")
}

// ---- Slack places ----

/// A Slack thread's time as digits, however it is written ("1734.5678", "p17345678").
fn digits(s: &str) -> String {
    s.chars().filter(char::is_ascii_digit).collect()
}

/// `{channel, thread}` of a tool input or a card, checked: None without a channel.
fn slack_place(v: Option<&Value>) -> Result<Option<Value>, Refusal> {
    let Some(v) = v.filter(|v| !v.is_null()) else { return Ok(None) };
    let text = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
    let (channel, thread) = (text("channel"), text("thread"));
    if channel.len() < 8 || !channel.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()) {
        return Err(bad("slack.channel must be the Slack channel or user id you send to, like C0123456789"));
    }
    if !thread.is_empty() && digits(&thread).len() < 10 {
        return Err(bad("slack.thread must be the thread's timestamp (thread_ts), like 1766480000.123456"));
    }
    Ok(Some(if thread.is_empty() { json!({ "channel": channel }) } else { json!({ "channel": channel, "thread": thread }) }))
}

fn same_place(a: &Value, b: &Value) -> bool {
    let t = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    t(a, "channel") == t(b, "channel") && digits(&t(a, "thread")) == digits(&t(b, "thread"))
}

// ---- Always OK ----

/// What goes out without asking. Read whole: the user adds each line by hand, so there are a handful.
pub fn rules(root: &Path) -> Vec<Value> {
    files::read_list(&root.join("always-ok.json")).ok().flatten().unwrap_or_default()
}

fn change_rules<T>(root: &Path, change: impl FnOnce(&mut Vec<Value>) -> T) -> Result<T, Refusal> {
    let file = root.join("always-ok.json");
    let refuse = |e: std::io::Error| (500, format!("The Always OK list wasn't saved: {} can't be read ({e})", file.display()));
    let _g = RULES.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = match files::read_list(&file).map_err(refuse)? {
        Some(l) => l,
        None => {
            files::keep_copy(&file).map_err(refuse)?;
            Vec::new()
        }
    };
    let before = list.clone();
    let out = change(&mut list);
    if list != before {
        write_json(&file, &Value::Array(list), formats::SNIPPETS).map_err(|e| (500, e.to_string()))?;
    }
    Ok(out)
}

/// Whether the card is of a kind that can be always OK: a status reply in one Slack thread.
pub fn can_always(c: &Card) -> bool {
    st(c, "kind") == "status" && c.get("slack").and_then(|s| s.get("thread")).and_then(Value::as_str).is_some_and(|t| !t.is_empty())
}

fn rule_for(root: &Path, c: &Card) -> Option<Value> {
    if !can_always(c) {
        return None;
    }
    let place = c.get("slack")?;
    rules(root).into_iter().find(|r| r.get("kind").and_then(Value::as_str) == Some("status") && r.get("slack").is_some_and(|s| same_place(s, place)))
}

/// Adds the user's Always OK for this card's thread (once): its id.
fn add_rule(root: &Path, slug: &str, id: &str, c: &Card) -> Result<Option<String>, Refusal> {
    let Some(place) = c.get("slack").filter(|_| can_always(c)).cloned() else { return Ok(None) };
    change_rules(root, |list| {
        if let Some(r) = list.iter().find(|r| r.get("slack").is_some_and(|s| same_place(s, &place))) {
            return r.get("id").and_then(Value::as_str).map(str::to_string);
        }
        let rid = format!("ok_{}", short_id());
        list.push(json!({
            "id": rid, "kind": "status", "where": st(c, "where"), "to": st(c, "to"), "place": st(c, "place"), "slack": place,
            "board": slug, "ticketId": id, "at": now(), "used": 0,
        }));
        Some(rid)
    })
}

/// Removes one Always OK: the next message there asks again. The line removed.
pub fn remove_rule(tickets: &Tickets, root: &Path, rule: &str) -> Result<Value, Refusal> {
    let gone = change_rules(root, |list| list.iter().position(|r| r.get("id").and_then(Value::as_str) == Some(rule)).map(|i| list.remove(i)))?;
    let gone = gone.ok_or_else(|| (404, "That Always OK is not in the list any more.".to_string()))?;
    changed(tickets);
    Ok(gone)
}

/// The record or the Always OK list changed: open pages read them again.
fn changed(tickets: &Tickets) {
    tickets.bus.emit_json(json!({ "type": "sent-messages.updated" }));
}

// ---- The record ----

fn append_record(root: &Path, row: &Value) -> std::io::Result<()> {
    let _g = RECORD.lock().unwrap_or_else(|e| e.into_inner());
    let file = root.join("sent-messages.jsonl");
    let mut f = std::fs::OpenOptions::new().create(true).append(true).read(true).open(file)?;
    let mut line = String::new();
    // A line cut off by a crash or a full disk ends here, so it never swallows this one.
    let len = f.metadata()?.len();
    if len > 0 {
        let mut last = [0u8; 1];
        f.seek(SeekFrom::Start(len - 1))?;
        f.read_exact(&mut last)?;
        if last[0] != b'\n' {
            line.push('\n');
        }
    }
    line.push_str(&row.to_string());
    line.push('\n');
    f.write_all(line.as_bytes())
}

/// One page of the record, newest first: `{rows, before}`. `before`: the place an earlier answer gave (None: the end);
/// null in the answer when there is nothing older. Reads only the page's part of the file.
pub fn record_page(root: &Path, before: Option<u64>, limit: usize) -> std::io::Result<Value> {
    const BLOCK: u64 = 32 * 1024;
    let limit = limit.clamp(1, MAX_PAGE);
    let mut f = match std::fs::File::open(root.join("sent-messages.jsonl")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(json!({ "rows": [], "before": null })),
        r => r?,
    };
    let end = f.metadata()?.len().min(before.unwrap_or(u64::MAX));
    let mut from = end;
    let mut buf: Vec<u8> = Vec::new();
    // One line more than the page, so its first line is known to be whole.
    while from > 0 && buf.iter().filter(|b| **b == b'\n').count() <= limit {
        let n = BLOCK.min(from);
        from -= n;
        let mut block = vec![0u8; n as usize];
        f.seek(SeekFrom::Start(from))?;
        f.read_exact(&mut block)?;
        block.extend_from_slice(&buf);
        buf = block;
    }
    let mut rows = Vec::new();
    let mut at = buf.len();
    while at > 0 && rows.len() < limit {
        let stop = if buf[at - 1] == b'\n' { at - 1 } else { at };
        let start = buf[..stop].iter().rposition(|b| *b == b'\n').map_or(0, |i| i + 1);
        // A damaged line is left out; the rest still shows.
        if let Ok(v) = serde_json::from_slice::<Value>(&buf[start..stop])
            && v.is_object()
        {
            rows.push(v);
        }
        at = start;
    }
    let older = from + at as u64;
    Ok(json!({ "rows": rows, "before": if older > 0 { Value::from(older) } else { Value::Null } }))
}

// ---- What the AI does ----

fn short_id() -> String {
    crate::runs::js::random_uuid().chars().filter(char::is_ascii_alphanumeric).take(8).collect()
}

/// The ticket whose chat shows the cards of `id`: itself, or the main ticket of a hidden task.
pub fn host_of(tickets: &Tickets, slug: &str, id: &str) -> Result<Arc<Tk>, Refusal> {
    let t = tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
    if !t.hidden_tool() {
        return Ok(t);
    }
    let list = tickets.list(slug);
    Ok(crate::index::family::main_of(&list, &t).map(|i| list.tickets[i].clone()).unwrap_or(t))
}

/// What holds a list of `sendCards`: a ticket, or a teammate's chat on the Chat page (`quickchat/service/sends.rs`).
pub trait Keeper {
    /// The ticket's or the chat's id.
    fn id(&self) -> &str;
    fn board(&self) -> &str;
    /// Changes it under its own lock: `f` gets it as it is and gives what to change.
    fn update(&self, f: &mut dyn FnMut(&Map<String, Value>) -> Result<Map<String, Value>, Refusal>) -> Result<(), Refusal>;
    /// Where a sent message came from, for the record: `ticketId`, `title` and, for a chat, `bot`.
    fn source(&self, meta: &Map<String, Value>) -> Map<String, Value>;
    /// The record or the Always OK list changed.
    fn changed(&self);
}

/// A ticket's cards.
pub struct OnTicket<'a> {
    tickets: &'a Tickets,
    slug: &'a str,
    id: &'a str,
    /// The ticket after the last change.
    after: std::cell::RefCell<Option<Arc<Tk>>>,
}

impl<'a> OnTicket<'a> {
    pub fn new(tickets: &'a Tickets, slug: &'a str, id: &'a str) -> Self {
        OnTicket { tickets, slug, id, after: Default::default() }
    }
    fn ticket(self) -> Result<Arc<Tk>, Refusal> {
        self.after.into_inner().ok_or_else(|| (404, "ticket not found".to_string()))
    }
}

impl Keeper for OnTicket<'_> {
    fn id(&self) -> &str {
        self.id
    }
    fn board(&self) -> &str {
        self.slug
    }
    fn update(&self, f: &mut dyn FnMut(&Map<String, Value>) -> Result<Map<String, Value>, Refusal>) -> Result<(), Refusal> {
        *self.after.borrow_mut() = Some(self.tickets.update_with(self.slug, self.id, f)?);
        Ok(())
    }
    fn source(&self, meta: &Map<String, Value>) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("ticketId".into(), self.id.into());
        m.insert("title".into(), meta.get("title").cloned().unwrap_or(Value::Null));
        m
    }
    fn changed(&self) {
        changed(self.tickets);
    }
}

/// Changes one card under the keeper's lock: the card.
fn change(k: &dyn Keeper, card: &str, f: impl FnOnce(&Map<String, Value>, &mut Card) -> Result<(), Refusal>) -> Result<Card, Refusal> {
    let (mut out, mut f) = (None, Some(f));
    k.update(&mut |meta| {
        let mut list = list_of(meta);
        let c = list.iter_mut().filter_map(Value::as_object_mut).find(|c| st(c, "id") == card).ok_or_else(|| (404, "That message is not on this ticket any more.".to_string()))?;
        if let Some(f) = f.take() {
            f(meta, c)?;
        }
        out = Some(c.clone());
        Ok(patch(list))
    })?;
    Ok(out.unwrap_or_default())
}

fn list_of(meta: &Map<String, Value>) -> Vec<Value> {
    meta.get("sendCards").and_then(Value::as_array).cloned().unwrap_or_default()
}

/// The ticket's new `sendCards`: every open card, and the newest ones that are over.
fn patch(mut list: Vec<Value>) -> Map<String, Value> {
    let over = list.iter().filter(|c| c.as_object().is_some_and(closed)).count();
    let mut drop = over.saturating_sub(MAX_CLOSED);
    list.retain(|c| {
        let gone = drop > 0 && c.as_object().is_none_or(closed);
        if gone {
            drop -= 1;
        }
        !gone
    });
    let mut p = Map::new();
    p.insert("sendCards".into(), Value::Array(list));
    p
}

fn line(b: &Map<String, Value>, k: &str, max: usize) -> Result<Option<String>, Refusal> {
    match b.get(k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
            if s.chars().count() > max {
                return Err(bad(format!("{k} is too long (at most {max} characters)")));
            }
            Ok(Some(s))
        }
        Some(_) => Err(bad(format!("{k} must be text"))),
    }
}

fn link(b: &Map<String, Value>) -> Result<Option<String>, Refusal> {
    let l = line(b, "link", 2000)?;
    match l.as_deref() {
        Some(s) if !s.is_empty() && !(s.starts_with("https://") || s.starts_with("http://")) => Err(bad("link must start with https://")),
        _ => Ok(l),
    }
}

/// `offer_message`: a new card, or a change of one (`id`). A status reply in a thread that is always OK is approved at
/// once: the AI sends it now.
pub fn offer(tickets: &Tickets, root: &Path, slug: &str, own: &str, b: &Map<String, Value>) -> Result<Card, Refusal> {
    let host = host_of(tickets, slug, own)?;
    offer_in(&OnTicket::new(tickets, slug, &host.id), root, own, b)
}

/// `offer` for any keeper; `own`: who offers it, the keeper itself or a hidden task of it.
pub fn offer_in(k: &dyn Keeper, root: &Path, own: &str, b: &Map<String, Value>) -> Result<Card, Refusal> {
    let changing = b.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let mut set = Card::new();
    for (k, max) in [("to", 80), ("where", 40), ("place", 120), ("about", 160)] {
        if let Some(v) = line(b, k, max)? {
            set.insert(k.into(), v.into());
        }
    }
    if let Some(l) = link(b)? {
        set.insert("link".into(), l.into());
    }
    match b.get("text") {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) => {
            let s = tidy(s);
            if s.is_empty() {
                return Err(bad("text is required: the exact message"));
            }
            if s.chars().count() > MAX_TEXT {
                return Err(bad(format!("text is too long (at most {MAX_TEXT} characters)")));
            }
            set.insert("text".into(), s.into());
        }
        Some(_) => return Err(bad("text must be text")),
    }
    match b.get("files") {
        None | Some(Value::Null) => {}
        Some(Value::Array(a)) if a.len() <= 20 && a.iter().all(|f| f.as_str().is_some_and(|f| !f.trim().is_empty() && f.len() <= 1000)) => {
            set.insert("files".into(), Value::Array(a.clone()));
        }
        Some(_) => return Err(bad("files must list the attachments' paths or names (at most 20)")),
    }
    match b.get("kind").and_then(Value::as_str) {
        None => {}
        Some(k @ ("status" | "message")) => {
            set.insert("kind".into(), k.into());
        }
        Some(_) => return Err(bad("kind must be status or message")),
    }
    if let Some(p) = slack_place(b.get("slack"))? {
        set.insert("slack".into(), p);
    }
    if changing.is_none() {
        for (k, what) in [("to", "who gets it"), ("where", "the app it goes out in, like WhatsApp or Slack"), ("text", "the exact message")] {
            if st(&set, k).is_empty() {
                return Err(bad(format!("{k} is required: {what}")));
            }
        }
    } else if ["to", "where"].iter().any(|k| set.get(*k).and_then(Value::as_str) == Some("")) {
        return Err(bad("to and where can't be empty"));
    }
    let from = if k.id() == own { None } else { Some(own.to_string()) };
    let mut used = None;
    let card = match changing {
        None => {
            let mut c = Card::new();
            c.insert("id".into(), format!("m_{}", short_id()).into());
            c.insert("state".into(), "waiting".into());
            c.insert("version".into(), 1.into());
            c.insert("at".into(), now().into());
            if let Some(f) = from {
                c.insert("from".into(), f.into());
            }
            c.extend(set);
            used = always(root, &mut c);
            k.update(&mut |meta| {
                let mut list = list_of(meta);
                list.push(Value::Object(c.clone()));
                Ok(patch(list))
            })?;
            c
        }
        Some(id) => {
            change(k, &id, |_, c| {
                mine(c, own, k.id())?;
                match st(c, "state") {
                    "sent" => return Err((409, "this message was already sent; offer a new one".into())),
                    "withdrawn" => return Err((409, "this message was withdrawn; offer a new one".into())),
                    _ => {}
                }
                let what = |c: &Card| ["to", "where", "place", "text", "files", "slack", "link"].map(|k| c.get(k).cloned().unwrap_or(Value::Null));
                let before = what(c);
                c.extend(set);
                if what(c) == before {
                    return Ok(());
                }
                ask_again(c);
                c.shift_remove("stopped");
                used = always(root, c);
                Ok(())
            })?
        }
    };
    if let Some(rule) = used {
        count_use(root, &rule);
        k.changed();
    }
    Ok(card)
}

/// What would be sent changed: the user is asked (again). A yes that was given keeps its `approvedText`.
fn ask_again(c: &mut Card) {
    // An Always OK is no yes to this text, so nothing is held to it.
    if st(c, "via") == "always" {
        c.shift_remove("approvedText");
    }
    c.insert("version".into(), (version(c) + 1).into());
    c.insert("state".into(), "waiting".into());
    // The chat shows the card from here on, after the reply that changed it. Only its place: `version` is what a yes names.
    c.insert("askedAt".into(), now().into());
    for k in ["goAt", "always", "via", "edited", "error", "closedAt", "approvedAt", "given", "unsure", "passed"] {
        c.shift_remove(k);
    }
}

/// The card's thread is always OK: it is approved now. The rule's id.
fn always(root: &Path, c: &mut Card) -> Option<String> {
    let rule = rule_for(root, c)?.get("id")?.as_str()?.to_string();
    let at = now();
    c.insert("state".into(), "approved".into());
    c.insert("via".into(), "always".into());
    c.insert("rule".into(), rule.clone().into());
    c.insert("approvedText".into(), c.get("text").cloned().unwrap_or(Value::Null));
    c.insert("approvedAt".into(), at.clone().into());
    // The tool's answer is the yes.
    c.insert("given".into(), at.into());
    Some(rule)
}

fn count_use(root: &Path, rule: &str) {
    let r = change_rules(root, |list| {
        if let Some(r) = list.iter_mut().find(|r| r.get("id").and_then(Value::as_str) == Some(rule)) {
            r["used"] = (r.get("used").and_then(Value::as_u64).unwrap_or(0) + 1).into();
            r["lastAt"] = now().into();
        }
    });
    if let Err((_, e)) = r {
        eprintln!("board: always-ok: {e}");
    }
}

/// The card is the caller's own: the ticket that offered it, or its main ticket.
fn mine(c: &Card, own: &str, host: &str) -> Result<(), Refusal> {
    if own == host || st(c, "from") == own { Ok(()) } else { Err((403, "that message is another ticket's".into())) }
}

/// `update_message`: the AI says what became of its message: `sent` (with the text as it stands in the chat now, which
/// is compared with the approved one), `failed` (with why) or `withdrawn`. The same report twice changes nothing.
pub fn report(tickets: &Tickets, root: &Path, slug: &str, own: &str, id: &str, b: &Map<String, Value>) -> Result<Card, Refusal> {
    let host = host_of(tickets, slug, own)?;
    report_in(&OnTicket::new(tickets, slug, &host.id), root, own, id, b)
}

pub fn report_in(k: &dyn Keeper, root: &Path, own: &str, id: &str, b: &Map<String, Value>) -> Result<Card, Refusal> {
    let state = match b.get("state").and_then(Value::as_str) {
        Some(s @ ("sent" | "failed" | "withdrawn")) => s,
        _ => return Err(bad("state must be sent, failed or withdrawn")),
    };
    let text = b.get("text").and_then(Value::as_str).map(tidy).filter(|t| !t.is_empty());
    if state == "sent" && text.is_none() {
        return Err(bad("text is required with sent: read the message back where it went out and give its text as it stands there"));
    }
    if text.as_ref().is_some_and(|t| t.chars().count() > MAX_TEXT * 2) {
        return Err(bad("text is too long"));
    }
    let error = line(b, "error", 300)?.filter(|e| !e.is_empty());
    if state == "failed" && error.is_none() {
        return Err(bad("error is required with failed: why it didn't go out, in one plain line"));
    }
    let url = link(b)?.filter(|l| !l.is_empty());
    let mut row = None;
    let card = change(k, id, |meta, c| {
        mine(c, own, k.id())?;
        let was = st(c, "state").to_string();
        if was == state && state != "failed" {
            return Ok(());
        }
        if was == "sent" {
            return Err((409, "this message was already reported as sent".into()));
        }
        let at = now();
        for k in ["goAt", "always", "unsure", "passed"] {
            c.shift_remove(k);
        }
        c.insert("state".into(), state.into());
        match state {
            "sent" => {
                let read = text.clone().unwrap_or_default();
                // The approved text went out after all, not the change the card asked about.
                let approved = Some(st(c, "approvedText")).filter(|a| !a.is_empty()).unwrap_or(st(c, "text")).to_string();
                c.insert("text".into(), approved.clone().into());
                c.insert("sentAt".into(), at.clone().into());
                if let Some(u) = &url {
                    c.insert("sentLink".into(), u.clone().into());
                }
                let differs = !same_message(&approved, &read);
                if differs {
                    c.insert("sentText".into(), read.clone().into());
                }
                // Never approved on the card: the user may have said yes in the chat. The record says it as it is.
                let via = if c.contains_key("approvedText") { st(c, "via") } else { "none" };
                let mut r = json!({
                    "id": st(c, "id"), "at": at, "board": k.board(), "ticketId": null, "title": null,
                    "to": st(c, "to"), "where": st(c, "where"), "place": st(c, "place"), "text": if differs { &read } else { &approved },
                    "link": url.clone().or_else(|| Some(st(c, "link").to_string()).filter(|l| !l.is_empty())), "via": via,
                    "files": c.get("files").cloned().unwrap_or_else(|| json!([])),
                });
                for (name, v) in k.source(meta) {
                    r[name] = v;
                }
                if is(c, "edited") {
                    r["edited"] = true.into();
                }
                if differs {
                    r["approvedText"] = approved.into();
                }
                row = Some(r);
            }
            "failed" => {
                c.insert("error".into(), error.clone().unwrap_or_default().into());
            }
            _ => {
                c.insert("closedAt".into(), at.into());
            }
        }
        c.shift_remove("stopped");
        Ok(())
    })?;
    if let Some(r) = row {
        // The ticket already says it was sent; a record that can't be written is said in the log, not to the AI, which
        // would think the message didn't go out.
        if let Err(e) = append_record(root, &r) {
            eprintln!("board: sent-messages.jsonl can't be written: {e}");
        }
        k.changed();
    }
    Ok(card)
}

/// Before Claude sends a Slack message from ticket `own`: None lets it go. Some: the user approved another text for this
/// very place on a card that is still open, so the message is stopped and the card asks the user about the new text.
/// Nothing else is looked at: another place, a ticket without such a card, or the approved text itself always goes.
pub fn check(tickets: &Tickets, slug: &str, own: &str, b: &Map<String, Value>) -> Result<Option<Card>, Refusal> {
    if slack_place(b.get("slack"))?.is_none() {
        return Ok(None);
    }
    let host = host_of(tickets, slug, own)?;
    check_in(&OnTicket::new(tickets, slug, &host.id), &cards(&host.json), own, b)
}

/// The same wherever the cards are kept; `all` are the ones there now.
pub fn check_in(k: &dyn Keeper, all: &[&Card], own: &str, b: &Card) -> Result<Option<Card>, Refusal> {
    let Some(place) = slack_place(b.get("slack"))? else { return Ok(None) };
    let text = tidy(b.get("text").and_then(Value::as_str).unwrap_or(""));
    let holds = |c: &Card| !closed(c) && st(c, "passed").is_empty() && !st(c, "approvedText").is_empty() && st(c, "via") != "always" && (st(c, "from") == own || (st(c, "from").is_empty() && k.id() == own)) && c.get("slack").is_some_and(|s| same_place(s, &place));
    let held: Vec<Card> = all.iter().filter(|c| holds(c)).map(|c| (*c).clone()).collect();
    if held.is_empty() {
        return Ok(None);
    }
    if let Some(c) = held.iter().find(|c| tidy(st(c, "approvedText")) == text) {
        // The approved text goes out now: the place is free again, also when the AI forgets to report it.
        change(k, st(c, "id"), |_, c| {
            c.insert("passed".into(), now().into());
            Ok(())
        })?;
        return Ok(None);
    }
    // A status reply the user made always OK has its yes, whatever another card waits for.
    let always = |c: &Card| st(c, "state") == "approved" && st(c, "via") == "always" && tidy(st(c, "approvedText")) == text;
    if all.iter().any(|c| always(c) && c.get("slack").is_some_and(|s| same_place(s, &place))) {
        return Ok(None);
    }
    let first = held.iter().find(|c| st(c, "state") == "approved").unwrap_or(&held[0]);
    let id = st(first, "id").to_string();
    if text.is_empty() || (st(first, "state") != "approved" && tidy(st(first, "text")) == text) {
        return Ok(Some(first.clone()));
    }
    let card = change(k, &id, |_, c| {
        // Read again under the lock: the user may have answered meanwhile.
        if closed(c) {
            return Ok(());
        }
        c.insert("text".into(), text.clone().into());
        ask_again(c);
        c.insert("stopped".into(), now().into());
        Ok(())
    })?;
    Ok((!closed(&card)).then_some(card))
}

// ---- What the user does ----

/// What the user's tap found when it can't do anything, in words an alert can show.
fn too_late(c: &Card) -> Refusal {
    (409, match st(c, "state") {
        "counting" | "approved" => "This message is already on its way.",
        "sent" => "This message was already sent.",
        "withdrawn" => "This message was withdrawn, so nothing was sent.",
        "dismissed" => "You chose Not now for this message. Nothing was sent.",
        _ => "This message changed. Open the ticket to read it before you send it.",
    }
    .into())
}

/// Send (with the text as the user left it): the message goes to the AI after `UNDO_MS`. `via`: ticket, phone or alert.
/// A failed or unsure one is tried again; one the user turned down is brought back first.
pub fn send(tickets: &Tickets, slug: &str, host: &str, id: &str, b: &Map<String, Value>) -> Result<(Arc<Tk>, Card), Refusal> {
    let k = OnTicket::new(tickets, slug, host);
    let c = send_in(&k, id, b)?;
    Ok((k.ticket()?, c))
}

pub fn send_in(k: &dyn Keeper, id: &str, b: &Map<String, Value>) -> Result<Card, Refusal> {
    let seen = b.get("version").and_then(Value::as_u64).ok_or_else(|| bad("version is required"))?;
    let via = match b.get("via").and_then(Value::as_str) {
        Some(v @ ("alert" | "phone")) => v,
        _ => "ticket",
    };
    let text = match b.get("text") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let s = tidy(s);
            if s.is_empty() {
                return Err(bad("The message is empty."));
            }
            if s.chars().count() > MAX_TEXT {
                return Err(bad(format!("The message is too long (at most {MAX_TEXT} characters).")));
            }
            Some(s)
        }
        Some(_) => return Err(bad("text must be text")),
    };
    let always = b.get("always") == Some(&Value::Bool(true));
    change(k, id, |_, c| {
        // Another try is asked for on the card, which says what went wrong; an alert may be from before that.
        if via == "alert" && (st(c, "state") == "failed" || unsure(c)) {
            return Err((409, "It is not clear that this message went out. Open the ticket to look and send it again.".into()));
        }
        if !(asks(c) || unsure(c)) || version(c) != seen {
            // A changed message says so, even while it waits.
            return Err(if asks(c) { too_late(&Card::new()) } else { too_late(c) });
        }
        if let Some(t) = text.filter(|t| t != st(c, "text")) {
            c.insert("text".into(), t.into());
            c.insert("version".into(), (version(c) + 1).into());
            c.insert("edited".into(), true.into());
        }
        c.insert("state".into(), "counting".into());
        c.insert("goAt".into(), iso(ckanban_core::time::now_ms() + UNDO_MS).into());
        c.insert("via".into(), via.into());
        if always && can_always(c) {
            c.insert("always".into(), true.into());
        }
        for k in ["stopped", "unsure"] {
            c.shift_remove(k);
        }
        Ok(())
    })
}

/// Undo within the 10 seconds: the AI never hears of it.
pub fn undo(tickets: &Tickets, slug: &str, host: &str, id: &str) -> Result<(Arc<Tk>, Card), Refusal> {
    let k = OnTicket::new(tickets, slug, host);
    let c = undo_in(&k, id)?;
    Ok((k.ticket()?, c))
}

pub fn undo_in(k: &dyn Keeper, id: &str) -> Result<Card, Refusal> {
    change(k, id, |_, c| {
        if st(c, "state") != "counting" {
            return Err(if matches!(st(c, "state"), "approved" | "sent") { (409, "Too late to undo: the message is already on its way.".into()) } else { too_late(c) });
        }
        c.insert("state".into(), "waiting".into());
        for k in ["goAt", "always", "via", "error", "given", "approvedAt"] {
            c.shift_remove(k);
        }
        Ok(())
    })
}

/// Not now, and Bring it back.
pub fn put_away(tickets: &Tickets, slug: &str, host: &str, id: &str, away: bool) -> Result<(Arc<Tk>, Card), Refusal> {
    let k = OnTicket::new(tickets, slug, host);
    let c = put_away_in(&k, id, away)?;
    Ok((k.ticket()?, c))
}

pub fn put_away_in(k: &dyn Keeper, id: &str, away: bool) -> Result<Card, Refusal> {
    change(k, id, |_, c| {
        if away {
            if st(c, "state") == "dismissed" {
                return Ok(());
            }
            if !(asks(c) || unsure(c)) {
                return Err(too_late(c));
            }
            c.insert("state".into(), "dismissed".into());
            c.insert("closedAt".into(), now().into());
            // The card is closed: the yes it had is over.
            for k in ["approvedText", "approvedAt", "given", "via", "error", "stopped", "unsure", "passed"] {
                c.shift_remove(k);
            }
        } else {
            if st(c, "state") != "dismissed" {
                return Err(too_late(c));
            }
            c.insert("state".into(), "waiting".into());
            c.shift_remove("closedAt");
        }
        Ok(())
    })
}

// ---- Handing the yes over (`runloop/send_cards.rs`) ----

/// When the ticket's next yes is due: the first `goAt`, or now for one that was approved but not handed over.
pub fn next_due(t: &Map<String, Value>) -> Option<f64> {
    cards(t)
        .iter()
        .filter_map(|c| match st(c, "state") {
            "counting" => Some(parse_date(st(c, "goAt")).unwrap_or(0.0)),
            "approved" if st(c, "given").is_empty() => Some(0.0),
            _ => None,
        })
        .reduce(f64::min)
}

/// The 10 seconds are over: the cards due now become approved, with their Always OK. All approved cards of the ticket
/// that still have to be handed over.
pub fn approve_due(tickets: &Tickets, root: &Path, slug: &str, host: &str, now_ms: f64) -> Result<Vec<Card>, Refusal> {
    approve_due_in(&OnTicket::new(tickets, slug, host), root, now_ms)
}

pub fn approve_due_in(k: &dyn Keeper, root: &Path, now_ms: f64) -> Result<Vec<Card>, Refusal> {
    let mut out = Vec::new();
    let mut ruled = Vec::new();
    k.update(&mut |meta| {
        let mut list = list_of(meta);
        for c in list.iter_mut().filter_map(Value::as_object_mut) {
            if st(c, "state") == "counting" && parse_date(st(c, "goAt")).unwrap_or(0.0) <= now_ms {
                c.insert("state".into(), "approved".into());
                c.insert("approvedText".into(), c.get("text").cloned().unwrap_or(Value::Null));
                c.insert("approvedAt".into(), now().into());
                // What was on screen before this yes (another phone's alert) can't give a second one.
                c.insert("version".into(), (version(c) + 1).into());
                c.insert("tries".into(), (c.get("tries").and_then(Value::as_u64).unwrap_or(0) + 1).into());
                for k in ["goAt", "given", "passed"] {
                    c.shift_remove(k);
                }
                if c.shift_remove("always").is_some() {
                    c.insert("alwaysAdded".into(), true.into());
                    ruled.push(c.clone());
                }
            }
            if st(c, "state") == "approved" && st(c, "given").is_empty() {
                out.push(c.clone());
            }
        }
        Ok(patch(list))
    })?;
    for c in &ruled {
        match add_rule(root, k.board(), k.id(), c) {
            Ok(_) => k.changed(),
            Err((_, e)) => eprintln!("board: {}/{}: {e}", k.board(), k.id()),
        }
    }
    Ok(out)
}

/// The yes of these cards reached the AI's chat (`error` None), or it never can: then the card says why.
pub fn handed_over(tickets: &Tickets, slug: &str, host: &str, ids: &[String], error: Option<&str>) -> Result<(), Refusal> {
    handed_over_in(&OnTicket::new(tickets, slug, host), ids, error)
}

pub fn handed_over_in(k: &dyn Keeper, ids: &[String], error: Option<&str>) -> Result<(), Refusal> {
    k.update(&mut |meta| {
            let mut list = list_of(meta);
            for c in list.iter_mut().filter_map(Value::as_object_mut) {
                if !ids.iter().any(|i| i == st(c, "id")) || st(c, "state") != "approved" {
                    continue;
                }
                match error {
                    None => {
                        c.insert("given".into(), now().into());
                    }
                    Some(e) => {
                        c.insert("state".into(), "failed".into());
                        c.insert("error".into(), e.into());
                    }
                }
            }
            Ok(patch(list))
        })
}

/// A yes that was marked as handed over but reached nobody: it is due again.
pub fn not_handed_in(k: &dyn Keeper, ids: &[String]) -> Result<(), Refusal> {
    k.update(&mut |meta| {
        let mut list = list_of(meta);
        for c in list.iter_mut().filter_map(Value::as_object_mut).filter(|c| unreported(c) && ids.iter().any(|i| i == st(c, "id"))) {
            c.shift_remove("given");
        }
        Ok(patch(list))
    })
}

/// The AI's run is over without a word about these cards: the user is asked to look.
pub fn mark_unsure(tickets: &Tickets, slug: &str, host: &str, ids: &[String]) -> Result<Arc<Tk>, Refusal> {
    let k = OnTicket::new(tickets, slug, host);
    mark_unsure_in(&k, ids)?;
    k.ticket()
}

pub fn mark_unsure_in(k: &dyn Keeper, ids: &[String]) -> Result<(), Refusal> {
    k.update(&mut |meta| {
        let mut list = list_of(meta);
        for c in list.iter_mut().filter_map(Value::as_object_mut).filter(|c| unreported(c) && ids.iter().any(|i| i == st(c, "id"))) {
            c.insert("unsure".into(), true.into());
        }
        Ok(patch(list))
    })
}

/// The words that name one yes in the AI's chat, so a yes is never handed over twice (`runloop/send_cards.rs`).
pub fn yes_mark(c: &Card) -> String {
    format!("{} (yes {})", st(c, "id"), c.get("tries").and_then(Value::as_u64).unwrap_or(1))
}

/// What the AI reads when the user approved these cards.
pub fn yes_text(list: &[Card]) -> String {
    let one = |c: &Card| {
        let mut out = format!("Message {}: send it to {}", yes_mark(c), to_where(c));
        if !st(c, "place").is_empty() {
            out.push_str(&format!(", {}", st(c, "place")));
        }
        if let Some(s) = c.get("slack") {
            let t = |k: &str| s.get(k).and_then(Value::as_str).unwrap_or("");
            out.push_str(&format!(" (Slack channel {}{})", t("channel"), if t("thread").is_empty() { String::new() } else { format!(", thread {}", t("thread")) }));
        }
        if !st(c, "link").is_empty() {
            out.push_str(&format!(". The chat: {}", st(c, "link")));
        }
        if is(c, "edited") {
            out.push_str(". The user changed the text, so use this one");
        }
        let files: Vec<&str> = c.get("files").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        if !files.is_empty() {
            out.push_str(&format!(". Attach: {}", files.join(", ")));
        }
        if c.get("tries").and_then(Value::as_u64).unwrap_or(1) > 1 {
            out.push_str(". This is another try: look there first, and if the message already went out, only report it");
        }
        format!("{out}. The exact text, between the lines:\n-----\n{}\n-----", st(c, "approvedText"))
    };
    let it = if list.len() == 1 { "this message" } else { "these messages, each once" };
    format!(
        "The user pressed Send. Send {it} now, exactly as written below, and change nothing. Then read it back where it went out and call update_message with its id, state \"sent\", the text as it stands there and its link. If it can't go out, call update_message with state \"failed\" and why; do the same when it would carry the name of someone other than the user and they didn't agree to that. If you already sent it, don't send it again, only report it. Then answer with one short sentence: the card shows the user the rest.\n\n{}",
        list.iter().map(one).collect::<Vec<_>>().join("\n\n")
    )
}

#[cfg(test)]
#[path = "send_cards_tests.rs"]
mod tests;

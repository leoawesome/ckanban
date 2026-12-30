//! What people write on a shared ticket (`tickets/<id>/share-messages.jsonl`, 0600): one line per change, the whole
//! message each time. The first line of an id gives its place, the last one counts.
//!
//! A log is read through once, line by line, to learn where each message's newest line is (`Log::open`, off the async
//! threads); after that a page reads only its own lines. Only messages still on their way (waiting or counting) stay in
//! memory whole.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const FILE: &str = "share-messages.jsonl";
pub const PAGE: usize = 50;
/// A line longer than this isn't one of ours (20,000 characters, twice, escaped).
const LINE_MAX: u64 = 1 << 20;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Waiting,
    Counting,
    Sent,
    Skipped,
    Direct,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum CheckState {
    Checking,
    Fine,
    Ask,
}

/// The look at a message of a person who sends without asking (`check.rs`). Only the user's side ever gets it. It goes
/// when the user acts on the message, so `fine` on one that counts or was sent means it went by itself.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Check {
    pub state: CheckState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// With `ask`, when the message would change something the user decided: that, and what the person wants instead.
    /// Always both.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decided: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wants: Option<String>,
}

impl Check {
    fn of(state: CheckState, why: Option<&str>) -> Check {
        Check { state, why: why.map(str::to_string), decided: None, wants: None }
    }
    pub fn checking() -> Check {
        Check::of(CheckState::Checking, None)
    }
    pub fn fine() -> Check {
        Check::of(CheckState::Fine, None)
    }
    pub fn ask(why: &str) -> Check {
        Check::of(CheckState::Ask, Some(why))
    }
    pub fn change(why: &str, decided: &str, wants: &str) -> Check {
        Check { decided: Some(decided.into()), wants: Some(wants.into()), ..Check::ask(why) }
    }
}

/// Why a message waits whose check a restart cut off.
const CUT_OFF: &str = "the board restarted during the check";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub at: String,
    pub version: u64,
    pub from: String,
    pub name: String,
    pub color: u8,
    pub text: String,
    #[serde(default)]
    pub files: Vec<String>,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_name: Option<String>,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub go_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alerted_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alerts_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminded_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_text: Option<String>,
    /// The page's id for it: sent again, it gives this message. Never shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// The Send it goes out with (a UUID, the same for all of that Send). Never shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<Check>,
    /// What the AI waited for an answer to when this was checked (`check.rs`). Never shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saw: Option<String>,
    /// How often it was checked again because the AI had written something new, and when the last time began. Never shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub again: Option<Again>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Again {
    pub times: u32,
    pub at: String,
}

impl Message {
    /// For the user's side only.
    pub fn view(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Value::Object(m) = &mut v {
            m.shift_remove("requestId");
            m.shift_remove("batch");
            m.shift_remove("saw");
            m.shift_remove("again");
        }
        v
    }
    /// For the people of the share: nothing of a check.
    pub fn view_for_people(&self) -> Value {
        let mut v = self.view();
        if let Value::Object(m) = &mut v {
            m.shift_remove("check");
        }
        v
    }
    /// Its check isn't over: no alert yet.
    pub fn checking(&self) -> bool {
        self.state == State::Waiting && self.check.as_ref().is_some_and(|c| c.state == CheckState::Checking)
    }
    /// It counts down because its check said so, not because the user sent it.
    pub fn by_itself(&self) -> bool {
        self.state == State::Counting && self.check.as_ref().is_some_and(|c| c.state == CheckState::Fine)
    }
    /// It waits for the user to do something.
    pub fn needs_user(&self) -> bool {
        self.state == State::Waiting && !self.checking()
    }
    pub fn pending(&self) -> bool {
        matches!(self.state, State::Waiting | State::Counting)
    }
    /// Who may see it: `person`, or None for the user.
    pub fn seen_by(&self, person: Option<&str>) -> bool {
        self.state != State::Direct || person.is_none_or(|p| self.from == p || self.to == p)
    }
}

#[derive(Clone, Copy)]
struct Spot {
    at: u64,
    len: u32,
}

/// One ticket's messages.
pub struct Log {
    file: PathBuf,
    size: u64,
    order: Vec<String>,
    spots: HashMap<String, Spot>,
    /// Page request ids, so a repeat finds its message after a restart too.
    requests: HashMap<String, String>,
    pending: Vec<Message>,
}

impl Log {
    /// Reads the log through once. A missing file is an empty log; a line cut off by a crash is skipped.
    pub fn open(dir: &Path) -> std::io::Result<Log> {
        let mut log = Log { file: dir.join(FILE), size: 0, order: vec![], spots: HashMap::new(), requests: HashMap::new(), pending: vec![] };
        let f = match std::fs::File::open(&log.file) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(log),
            Err(e) => return Err(e),
        };
        let mut r = BufReader::new(f);
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = (&mut r).take(LINE_MAX).read_until(b'\n', &mut line)? as u64;
            if n == 0 {
                break;
            }
            if let Ok(m) = serde_json::from_slice::<Message>(&line) {
                log.note(m, Spot { at: log.size, len: n as u32 });
            }
            log.size += n;
        }
        // Nothing checks them any more. Said again at each start until something else is written.
        for m in log.pending.iter_mut().filter(|m| m.checking()) {
            m.check = Some(Check::ask(CUT_OFF));
        }
        Ok(log)
    }

    fn note(&mut self, m: Message, spot: Spot) {
        if self.spots.insert(m.id.clone(), spot).is_none() {
            self.order.push(m.id.clone());
        }
        if let Some(r) = &m.request_id {
            self.requests.insert(format!("{}\n{r}", m.from), m.id.clone());
        }
        match (self.pending.iter().position(|p| p.id == m.id), m.pending()) {
            (Some(i), true) => self.pending[i] = m,
            (Some(i), false) => drop(self.pending.remove(i)),
            (None, true) => self.pending.push(m),
            (None, false) => {}
        }
    }

    /// Adds these messages' new state, in one write.
    pub fn write(&mut self, list: &[Message]) -> std::io::Result<()> {
        let mut out = Vec::new();
        let mut spots = Vec::new();
        let mut f = std::fs::OpenOptions::new().create(true).append(true).read(true).mode(0o600).open(&self.file)?;
        let end = f.seek(SeekFrom::End(0))?;
        // A line a crash cut off is closed first, so ours starts on its own line.
        if end > 0 {
            let mut last = [0u8];
            f.seek(SeekFrom::Start(end - 1))?;
            f.read_exact(&mut last)?;
            if last != [b'\n'] {
                out.push(b'\n');
            }
        }
        for m in list {
            let from = out.len();
            serde_json::to_writer(&mut out, m)?;
            out.push(b'\n');
            spots.push(Spot { at: end + from as u64, len: (out.len() - from) as u32 });
        }
        f.write_all(&out)?;
        f.sync_data()?;
        self.size = end + out.len() as u64;
        for (m, s) in list.iter().zip(spots) {
            self.note(m.clone(), s);
        }
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<Message> {
        if let Some(m) = self.pending.iter().find(|m| m.id == id) {
            return Some(m.clone());
        }
        let mut f = std::fs::File::open(&self.file).ok()?;
        self.read(&mut f, id)
    }

    pub fn by_request(&self, from: &str, request: &str) -> Option<Message> {
        self.get(self.requests.get(&format!("{from}\n{request}"))?)
    }

    fn read(&self, f: &mut std::fs::File, id: &str) -> Option<Message> {
        let s = self.spots.get(id)?;
        let mut buf = vec![0u8; s.len as usize];
        f.seek(SeekFrom::Start(s.at)).ok()?;
        f.read_exact(&mut buf).ok()?;
        serde_json::from_slice(&buf).ok()
    }

    /// Waiting and counting messages, oldest first.
    pub fn pending(&self) -> &[Message] {
        &self.pending
    }

    /// Up to `PAGE` messages `keep` lets through before `before` (None: the newest), oldest first, and where the next
    /// page goes on.
    pub fn page(&self, before: Option<&str>, keep: impl Fn(&Message) -> bool) -> (Vec<Message>, Option<String>) {
        let end = before.map_or(self.order.len(), |b| b.parse::<usize>().unwrap_or(0).min(self.order.len()));
        let mut out = Vec::new();
        let mut i = end;
        let Ok(mut f) = std::fs::File::open(&self.file) else { return (out, None) };
        // At most 500 looked at for one page, when most are not for this person.
        while i > 0 && out.len() < PAGE && end - i < 500 {
            i -= 1;
            let now = self.pending.iter().find(|m| m.id == self.order[i]).cloned();
            out.extend(now.or_else(|| self.read(&mut f, &self.order[i])).filter(&keep));
        }
        out.reverse();
        (out, (i > 0).then(|| i.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(id: &str, state: State) -> Message {
        Message {
            id: id.into(), at: "2026-12-26T10:00:00.000Z".into(), version: 1, from: "p_1".into(), name: "Maya".into(), color: 0, text: format!("text {id}"), files: vec![], to: "ai".into(), to_name: None,
            state, form: None, go_at: None, alerted_at: None, alerts_at: None, reminded_at: None, sent_at: None, sent_text: None, request_id: Some(format!("r{id}")), batch: None, check: None, saw: None, again: None,
        }
    }

    #[test]
    fn a_check_a_restart_cut_off_waits_for_the_user() {
        let dir = std::env::temp_dir().join(format!("cklog-{}", super::super::store::random_id(12)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut m = msg("a", State::Waiting);
        m.check = Some(Check::checking());
        Log::open(&dir).unwrap().write(&[m]).unwrap();
        let log = Log::open(&dir).unwrap();
        for m in [log.get("a").unwrap(), log.page(None, |_| true).0.remove(0)] {
            assert!(m.needs_user() && m.check == Some(Check::ask(CUT_OFF)));
            assert!(m.view()["check"]["state"] == "ask" && m.view_for_people().get("check").is_none());
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_last_line_counts_and_the_first_gives_the_place() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("cklog-{}", super::super::store::random_id(12)));
        std::fs::create_dir_all(&dir).unwrap();
        let mut log = Log::open(&dir).unwrap();
        for i in 0..120 {
            log.write(&[msg(&format!("m{i}"), State::Waiting)]).unwrap();
        }
        let mut old = log.get("m3").unwrap();
        old.state = State::Sent;
        old.version = 2;
        old.sent_text = Some("changed".into());
        log.write(&[old.clone()]).unwrap();
        assert_eq!(std::fs::metadata(dir.join(FILE)).unwrap().permissions().mode() & 0o777, 0o600);
        // A crash in the middle of a line loses only that line.
        std::fs::OpenOptions::new().append(true).open(dir.join(FILE)).unwrap().write_all(b"{\"id\":\"half").unwrap();
        let mut log = Log::open(&dir).unwrap();
        log.write(&[msg("last", State::Direct)]).unwrap();
        let log = Log::open(&dir).unwrap();
        assert_eq!(log.pending().len(), 119);
        assert_eq!(log.by_request("p_1", "rm3").unwrap(), old);
        assert!(log.by_request("p_2", "rm3").is_none());
        let (p1, c1) = log.page(None, |_| true);
        assert_eq!((p1.len(), p1[49].id.as_str(), p1[0].id.as_str()), (50, "last", "m71"));
        let (_, c2) = log.page(c1.as_deref(), |_| true);
        let (p3, c3) = log.page(c2.as_deref(), |_| true);
        assert_eq!((p3.len(), p3[3].sent_text.as_deref(), c3), (21, Some("changed"), None));
        assert!(log.page(None, |m| m.seen_by(Some("p_9"))).0.iter().all(|m| m.id != "last"));
        let v = old.view();
        assert!(v.get("requestId").is_none() && v["sentText"] == "changed");
        let _ = std::fs::remove_dir_all(dir);
    }
}

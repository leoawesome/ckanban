//! `shares.json`: the shared tickets, the people on them and the share address. Read once at start, kept in memory
//! and written whole (0600, `.json.tmp` then rename) by whoever changes it, off the async threads. A link's secret and
//! a person's pass are kept only as their SHA-256 and compared without an early exit.
//!
//! The list is small: at most `MAX_OPEN` open shares with `MAX_PEOPLE` people each; an ended share goes after a day.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine;
use ckanban_core::time::{iso, now_ms, parse_date};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const FILE: &str = "shares.json";
/// `shares.json` set aside because a change that takes access away couldn't be written: who starts from it can't know
/// what was lost, so every share in it is over.
const ASIDE: &str = "shares.unsaved.json";
pub const MAX_OPEN: usize = 20;
/// People kept per share who are in or ask to come in.
const MAX_PEOPLE: usize = 50;
/// Records of people who left, were removed or were told "not now", kept so their page can say so.
const MAX_GONE: usize = 50;
pub const DAY_MS: f64 = 86_400_000.0;
/// A share nobody visits this long ends.
pub const QUIET_END_MS: f64 = 7.0 * DAY_MS;
/// The page says "here" every 60 s; after this long without it the person isn't here.
const HERE_MS: f64 = 90_000.0;
/// A lost connection comes back on its own within this time.
const GONE_MS: f64 = 5_000.0;
/// `lastVisitAt` is written at most this often.
const VISIT_EVERY_MS: f64 = 60_000.0;

/// Not saved: tried again this often.
const RETRY_MS: f64 = 2_000.0;
/// All files the people of one share may add together, and how many may wait for a message.
pub const UPLOADS_MAX: u64 = 500 * 1024 * 1024;
const UPLOADS_WAITING: usize = 500;

/// The one answer for every name that can't be used: it doesn't tell who is on the ticket or on the board.
pub const NAME_TAKEN: &str = "that name can't be used here; type another";

/// Messages of one person that may go by themselves in 24 hours: each costs a check and a turn of the ticket's AI.
pub const AUTO_MAX: usize = 100;

/// One client may do a thing this often in ten minutes.
pub const WINDOW_MS: f64 = 600_000.0;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Address {
    pub hostname: String,
    pub dns_record_id: Option<String>,
    /// The tunnel's list holds the name (or is about to): every writer of the list keeps it.
    pub open: bool,
    /// When the address leads nowhere again; None while something is shared.
    pub closes_at: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Waiting,
    Declined,
    In,
    Left,
    Removed,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub id: String,
    pub name: String,
    pub color: u8,
    pub pass_hash: String,
    pub state: State,
    pub since: String,
    #[serde(default)]
    pub last_at: Option<String>,
    /// The user was alerted that this person asks to come in.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub told: bool,
    /// They left while they had to wait: coming back they wait again, also when the share lets everybody in.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub asks: bool,
    /// "Send without asking me": their messages go by themselves when a check finds nothing risky. Off for everyone who
    /// comes in, also again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto: bool,
    /// When messages of theirs went by themselves in the last day, at most `AUTO_MAX`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub auto_sent: Vec<String>,
}

impl Person {
    /// As many messages went by themselves in the last day as may.
    pub fn auto_full(&self, now: f64) -> bool {
        self.auto_sent.iter().filter(|t| now - at(Some(t)) < DAY_MS).count() >= AUTO_MAX
    }
}

/// Keys somebody filled in that the user wasn't told of yet (at night: in the morning). Names only.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct KeyAlert {
    pub at: String,
    pub name: String,
    pub keys: Vec<String>,
    /// The AI goes on with them.
    pub told: bool,
}

/// A file somebody added that no message is known to hold yet.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Upload {
    pub name: String,
    pub size: u64,
    pub at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub id: String,
    pub profile: String,
    pub ticket_id: String,
    pub secret_hash: String,
    pub since: String,
    /// People wait to be let in; off: whoever has the link is in.
    pub ask: bool,
    #[serde(default)]
    pub last_visit_at: Option<String>,
    /// The user kept it after a quiet day; asked again a day later.
    #[serde(default)]
    pub asked_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(default)]
    pub people: Vec<Person>,
    /// At most `UPLOADS_WAITING`; each goes when a message holds it, after a day, or with the share.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub uploads: Vec<Upload>,
    /// Bytes of the files messages hold.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub uploaded: u64,
    /// At most a few: each goes with its alert.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub key_alerts: Vec<KeyAlert>,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

impl Share {
    pub fn open(&self) -> bool {
        self.ended_at.is_none()
    }
    /// Bytes of every file added here that is still kept.
    pub fn stored(&self) -> u64 {
        self.uploads.iter().fold(self.uploaded, |a, u| a.saturating_add(u.size))
    }
    /// Whether a file of this size still fits.
    pub fn room(&self, size: u64) -> Result<(), Refusal> {
        if self.stored().saturating_add(size) > UPLOADS_MAX {
            return Err((413, "the files on this ticket reached 500 MB together; no more can be added".into()));
        }
        if self.uploads.len() >= UPLOADS_WAITING {
            return Err((429, "500 added files wait here without a message; send some first".into()));
        }
        Ok(())
    }
    pub fn person(&self, id: &str) -> Option<&Person> {
        self.people.iter().find(|p| p.id == id)
    }
    pub fn people_in(&self) -> impl Iterator<Item = &Person> {
        self.people.iter().filter(|p| p.state == State::In)
    }
    fn visited(&self) -> f64 {
        at(self.last_visit_at.as_deref()).max(at(Some(&self.since)))
    }
    /// More than a day without a visit (or since the user kept it).
    pub fn quiet(&self, now: f64) -> bool {
        self.open() && now - self.visited().max(at(self.asked_at.as_deref())) > DAY_MS
    }
}

fn at(t: Option<&str>) -> f64 {
    t.and_then(parse_date).unwrap_or(0.0)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct File {
    pub owner_name: Option<String>,
    pub address: Option<Address>,
    pub shares: Vec<Share>,
}

/// The share address the tunnel must keep leading here: its name while it is open. Read from disk, for the Cloudflare
/// setup, which the command line runs without the daemon.
pub fn open_host_on_disk(root: &Path) -> Option<String> {
    let a = read(root).address?;
    (a.open && !a.hostname.is_empty()).then_some(a.hostname)
}

/// The DNS record the board made for sharing.
pub fn record_on_disk(root: &Path) -> Option<Address> {
    read(root).address.filter(|a| a.dns_record_id.is_some())
}

fn read(root: &Path) -> File {
    read_aside(root).0
}

/// The file, and whether it is the one set aside (`ASIDE`). A `shares.json` beside that is newer: it was saved later.
fn read_aside(root: &Path) -> (File, bool) {
    if !root.join(FILE).exists() && root.join(ASIDE).exists() {
        let mut f = read_one(root, ASIDE);
        let now = now_ms();
        for s in f.shares.iter_mut().filter(|s| s.open()) {
            s.ended_at = Some(iso(now));
            s.why = Some("stopped".into());
        }
        closes_after(&mut f, now);
        return (f, true);
    }
    (read_one(root, FILE), false)
}

/// Nothing is shared any more: the address leads nowhere a day from now.
fn closes_after(f: &mut File, now: f64) {
    if !f.shares.iter().any(Share::open)
        && let Some(a) = &mut f.address
        && a.closes_at.is_none()
    {
        a.closes_at = Some(iso(now + DAY_MS));
    }
}

fn read_one(root: &Path, name: &str) -> File {
    let text = match std::fs::read_to_string(root.join(name)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return File::default(),
        Err(e) => {
            eprintln!("[share] can't read {name}: {e}");
            return File::default();
        }
    };
    serde_json::from_str(&text).unwrap_or_else(|e| {
        eprintln!("[share] {name} is damaged ({e}); nothing is shared");
        // Kept aside: the next save would overwrite it.
        let _ = std::fs::copy(root.join(name), root.join("shares.damaged.json"));
        File::default()
    })
}

/// Lowercase hex of SHA-256.
pub fn sha_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

/// Equal without an early exit, so the time taken doesn't tell how much of a hash matched.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).expect("random bytes");
    b
}

/// 32 random bytes, 43 base64url characters.
fn token() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random::<32>())
}

pub fn is_token(s: &str) -> bool {
    s.len() == 43 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// 10 letters and digits, each as likely as the others.
pub fn random_id(n: usize) -> String {
    const ABC: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut out = String::new();
    while out.len() < n {
        out.extend(random::<16>().iter().filter(|b| **b < 248).map(|b| ABC[(*b % 62) as usize] as char).take(n - out.len()));
    }
    out
}

pub fn is_share_id(s: &str) -> bool {
    s.len() == 10 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// A UUID (v4), as the run loop wants for a message that must go in once.
pub fn uuid() -> String {
    let mut b = random::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[..8], &h[8..12], &h[12..16], &h[16..20], &h[20..])
}

/// A name as saved: trimmed, 1 to 40 characters, nothing that breaks a line or hides in it.
pub fn clean_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() || !name.chars().any(char::is_alphanumeric) {
        return Err("type a name".into());
    }
    if name.chars().count() > 40 {
        return Err("a name is at most 40 characters".into());
    }
    if super::plain::plain_line(name) != name {
        return Err("a name can't hold line breaks or hidden characters".into());
    }
    // "@src/app.ts" in the user's message is a file, never a person.
    let ends_like_a_file = name.rsplit_once('.').is_some_and(|(_, e)| (1..=5).contains(&e.len()) && e.starts_with(|c: char| c.is_ascii_lowercase()) && e.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    if name.contains(['/', '\\']) || (ends_like_a_file && !name.contains(' ')) {
        return Err("that looks like a file; type a name".into());
    }
    Ok(name.to_string())
}

#[derive(Default, Clone, Copy)]
struct Presence {
    here: f64,
    streams: u32,
    closed: f64,
}

/// What isn't on the disk yet.
#[derive(Default)]
struct Unsaved {
    /// Since when; None: all is saved.
    since: Option<f64>,
    tried: f64,
    /// The user was alerted.
    told: bool,
    /// The board started from the file set aside: every share ended, and the user wasn't told yet.
    lost: bool,
}

pub type Refusal = (u16, String);

/// Why somebody wasn't let in.
#[derive(Debug, PartialEq)]
pub enum LetIn {
    /// They have this name now, not the one the user saw.
    Renamed(String),
    No(Refusal),
}

pub struct Joined {
    pub share: Share,
    pub person: String,
    /// The new pass, when this join made one.
    pub pass: Option<String>,
}

pub struct Store {
    root: PathBuf,
    file: Mutex<File>,
    writing: Mutex<()>,
    presence: Mutex<HashMap<(String, String), Presence>>,
    /// The moments of one kind of request, by client or person.
    counts: Mutex<HashMap<(&'static str, String), VecDeque<f64>>>,
    unsaved: Mutex<Unsaved>,
}

impl Store {
    pub fn load(root: &Path) -> Arc<Store> {
        let (file, aside) = read_aside(root);
        let ended = aside && file.shares.iter().any(|s| s.why.is_some());
        if aside {
            eprintln!("[share] the last change to {FILE} was never saved, so everything shared has ended");
        }
        let unsaved = Unsaved { since: aside.then(now_ms), told: aside, lost: ended, ..Default::default() };
        Arc::new(Store { root: root.to_path_buf(), file: Mutex::new(file), writing: Mutex::default(), presence: Mutex::default(), counts: Mutex::default(), unsaved: Mutex::new(unsaved) })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    #[cfg(test)]
    pub fn all(&self) -> File {
        self.file.lock().clone()
    }

    /// Reads something small without copying the list.
    pub fn with<T>(&self, f: impl FnOnce(&File) -> T) -> T {
        f(&self.file.lock())
    }

    /// Writes the newest state. Blocking. One writer at a time.
    pub fn save(&self) -> Result<(), Refusal> {
        self.write(false)
    }

    /// `ends`: the change takes access away. When it can't be written, the older file is set aside (a rename needs no
    /// space), so a restart can't open again what this closed.
    fn write(&self, ends: bool) -> Result<(), Refusal> {
        let _one = self.writing.lock();
        let v = serde_json::to_string_pretty(&*self.file.lock()).map_err(|e| (500, e.to_string()))?;
        let done = crate::outside::cloudflare::settings::write_private(&self.root.join(FILE), format!("{v}\n").as_bytes());
        let mut u = self.unsaved.lock();
        match done {
            Ok(()) => {
                if u.since.take().is_some() {
                    let _ = std::fs::remove_file(self.root.join(ASIDE));
                    eprintln!("[share] {FILE} is saved again");
                }
                u.told = false;
                Ok(())
            }
            Err(e) => {
                let now = now_ms();
                u.tried = now;
                if ends {
                    u.since.get_or_insert(now);
                    if let Err(e) = std::fs::rename(self.root.join(FILE), self.root.join(ASIDE))
                        && e.kind() != std::io::ErrorKind::NotFound
                    {
                        eprintln!("[share] can't set {FILE} aside either: {e}; a restart before it is saved would open what was closed");
                    }
                }
                Err((500, format!("can't save {FILE}: {e}")))
            }
        }
    }

    /// A change that took access away isn't on the disk yet.
    pub fn unsaved(&self) -> bool {
        self.unsaved.lock().since.is_some()
    }

    /// Tries again to save what couldn't be. True once it worked.
    pub fn save_again(&self, now: f64) -> bool {
        {
            let u = self.unsaved.lock();
            if u.since.is_none() || now - u.tried < RETRY_MS {
                return false;
            }
        }
        self.save().is_ok()
    }

    /// What the user must be alerted of now, once: `lost`, everything ended at the start; else a change isn't saved
    /// after two tries.
    pub fn alert_due(&self, now: f64) -> Option<bool> {
        let mut u = self.unsaved.lock();
        if std::mem::take(&mut u.lost) {
            return Some(true);
        }
        if u.told || u.since.is_none_or(|t| now - t < 2.0 * RETRY_MS) {
            return None;
        }
        u.told = true;
        Some(false)
    }

    /// Changes the state and saves it. A refusal from `f`, or a save that fails, changes nothing: whoever comes in or
    /// gets something new gets it only once it is on the disk.
    pub fn change<T>(&self, f: impl FnOnce(&mut File) -> Result<T, Refusal>) -> Result<T, Refusal> {
        let (out, before, after) = {
            let mut now = self.file.lock();
            let before = now.clone();
            match f(&mut now) {
                Ok(out) => (out, before, now.clone()),
                Err(e) => {
                    *now = before;
                    return Err(e);
                }
            }
        };
        if let Err(e) = self.write(false) {
            let mut now = self.file.lock();
            // Something else changed meanwhile: then this stays too, and goes with the next save.
            if *now == after {
                *now = before;
                drop(now);
                // In case another save got through with it in between.
                let _ = self.write(false);
            }
            return Err(e);
        }
        Ok(out)
    }

    /// A change that takes access away: it counts at once, also when it can't be saved, and is tried again until it is.
    pub fn close<T>(&self, f: impl FnOnce(&mut File) -> Result<T, Refusal>) -> Result<T, Refusal> {
        let out = f(&mut self.file.lock())?;
        if let Err((_, e)) = self.write(true) {
            eprintln!("[share] {e}; it counts already and is tried again");
        }
        Ok(out)
    }

    pub fn share(&self, sid: &str) -> Option<Share> {
        self.with(|f| f.shares.iter().find(|s| s.id == sid).cloned())
    }

    pub fn of_ticket(&self, slug: &str, id: &str) -> Option<Share> {
        self.with(|f| f.shares.iter().find(|s| s.open() && s.profile == slug && s.ticket_id == id).cloned())
    }

    pub fn is_shared(&self, slug: &str, id: &str) -> bool {
        self.with(|f| f.shares.iter().any(|s| s.open() && s.profile == slug && s.ticket_id == id))
    }

    /// `Colleagues::shared`: an ended share is kept for a day.
    pub fn shared_lately(&self, slug: &str, id: &str) -> Option<bool> {
        self.with(|f| f.shares.iter().filter(|s| s.profile == slug && s.ticket_id == id).map(Share::open).max())
    }

    pub fn open_shares(&self) -> Vec<Share> {
        self.with(|f| f.shares.iter().filter(|s| s.open()).cloned().collect())
    }

    /// A new share and its link's secret, which is not kept.
    pub fn create(&self, slug: &str, id: &str, owner: &str, ask: bool) -> Result<(Share, String), Refusal> {
        let owner = clean_name(owner).map_err(|e| (400, e))?;
        let secret = token();
        self.change(|f| {
            if f.shares.iter().any(|s| s.open() && s.profile == slug && s.ticket_id == id) {
                return Err((409, "already".into()));
            }
            if f.shares.iter().filter(|s| s.open()).count() >= MAX_OPEN {
                return Err((409, "too-many".into()));
            }
            let share = Share {
                id: random_id(10),
                profile: slug.into(),
                ticket_id: id.into(),
                secret_hash: sha_hex(secret.as_bytes()),
                since: iso(now_ms()),
                ask,
                last_visit_at: None,
                asked_at: None,
                ended_at: None,
                why: None,
                people: vec![],
                uploads: vec![],
                uploaded: 0,
                key_alerts: vec![],
            };
            f.owner_name = Some(owner);
            if let Some(a) = &mut f.address {
                a.closes_at = None;
            }
            f.shares.push(share.clone());
            Ok(share)
        })
        .map(|s| (s, secret))
    }

    /// Ends the open shares `which` picks. The ones it ended.
    pub fn end(&self, why: &str, which: impl Fn(&Share) -> bool) -> Vec<Share> {
        if !self.with(|f| f.shares.iter().any(|s| s.open() && which(s))) {
            return vec![];
        }
        let now = now_ms();
        self.close(|f| {
            let mut out = vec![];
            for s in f.shares.iter_mut().filter(|s| s.open() && which(s)) {
                s.ended_at = Some(iso(now));
                s.why = Some(why.into());
                out.push(s.clone());
            }
            closes_after(f, now);
            Ok(out)
        })
        .unwrap_or_default()
    }

    /// Forgets shares that ended over a day ago. True when it changed something.
    pub fn sweep(&self, now: f64) -> bool {
        let gone = |s: &Share| s.ended_at.as_deref().is_some_and(|t| now - at(Some(t)) > DAY_MS);
        if !self.with(|f| f.shares.iter().any(gone)) {
            return false;
        }
        self.close(|f| {
            f.shares.retain(|s| !gone(s));
            Ok(())
        })
        .is_ok()
    }

    /// Open shares nobody visited for a week.
    pub fn overdue(&self, now: f64) -> Vec<String> {
        self.with(|f| f.shares.iter().filter(|s| s.open() && now - s.visited() > QUIET_END_MS).map(|s| s.id.clone()).collect())
    }

    pub fn new_link(&self, sid: &str) -> Result<(Share, String), Refusal> {
        let secret = token();
        self.edit(sid, |s| {
            s.secret_hash = sha_hex(secret.as_bytes());
            Ok(())
        })
        .map(|s| (s, secret))
    }

    /// Changes one open share.
    pub fn edit(&self, sid: &str, f: impl FnOnce(&mut Share) -> Result<(), Refusal>) -> Result<Share, Refusal> {
        self.change(|all| {
            let s = all.shares.iter_mut().find(|s| s.open() && s.id == sid).ok_or((404, "not shared".to_string()))?;
            f(s)?;
            Ok(s.clone())
        })
    }

    /// `edit` for what takes access away (`close`).
    pub fn shut(&self, sid: &str, f: impl FnOnce(&mut Share) -> Result<(), Refusal>) -> Result<Share, Refusal> {
        self.close(|all| {
            let s = all.shares.iter_mut().find(|s| s.open() && s.id == sid).ok_or((404, "not shared".to_string()))?;
            f(s)?;
            Ok(s.clone())
        })
    }

    /// The open share this link opens. An unknown id takes the same work as a wrong secret.
    pub fn opens(&self, sid: &str, secret: &str) -> Option<Share> {
        let given = sha_hex(secret.as_bytes());
        self.with(|f| {
            let s = f.shares.iter().find(|s| s.open() && s.id == sid);
            let right = same(&given, s.map_or("0000000000000000000000000000000000000000000000000000000000000000", |s| &s.secret_hash));
            s.filter(|_| right).cloned()
        })
    }

    /// Whose pass this is on the share, open or ended.
    pub fn holder(&self, sid: &str, pass: &str) -> Option<(Share, Person)> {
        if !is_token(pass) {
            return None;
        }
        let given = sha_hex(pass.as_bytes());
        self.with(|f| {
            let s = f.shares.iter().find(|s| s.id == sid)?;
            let mut found = None;
            for p in &s.people {
                if same(&given, &p.pass_hash) {
                    found = Some(p);
                }
            }
            found.map(|p| (s.clone(), p.clone()))
        })
    }

    /// Asks to come in (or comes in, when the share doesn't ask). `pass`: the one the browser already holds.
    pub fn join(&self, sid: &str, name: &str, pass: Option<&str>) -> Result<Joined, Refusal> {
        let name = clean_name(name).map_err(|e| (400, e))?;
        let known = pass.and_then(|p| self.holder(sid, p)).map(|(_, p)| p);
        let fresh = known.is_none().then(token);
        let now = iso(now_ms());
        let mut who = String::new();
        let share = self.change(|f| {
            let owner = f.owner_name.clone().unwrap_or_default();
            let s = f.shares.iter_mut().find(|s| s.open() && s.id == sid).ok_or((410, "this link has closed".to_string()))?;
            free_name(s, &owner, &name, known.as_ref().map(|p| p.id.as_str()))?;
            // A person the user removed, or who waits already, asks, also on a share that lets everybody in.
            let state = match known.as_ref().map(|p| p.state) {
                Some(State::In) => State::In,
                Some(State::Removed | State::Declined | State::Waiting) => State::Waiting,
                Some(State::Left) if known.as_ref().is_some_and(|p| p.asks) => State::Waiting,
                _ if s.ask => State::Waiting,
                _ => State::In,
            };
            if known.as_ref().is_none_or(|p| !matches!(p.state, State::In | State::Waiting)) && s.people.iter().filter(|p| matches!(p.state, State::In | State::Waiting)).count() >= MAX_PEOPLE {
                return Err((429, "too many people ask to come in; try again later".into()));
            }
            match known.as_ref().and_then(|k| s.people.iter_mut().find(|p| p.id == k.id)) {
                Some(p) => {
                    p.name = name;
                    if p.state != state {
                        p.auto = false;
                        p.since = now.clone();
                        p.told = false;
                    }
                    p.state = state;
                    who = p.id.clone();
                }
                None => {
                    who = format!("p_{}", random_id(10));
                    let color = (0..6u8).min_by_key(|c| s.people.iter().filter(|p| p.color == *c && matches!(p.state, State::In | State::Waiting)).count()).unwrap_or(0);
                    s.people.push(Person { id: who.clone(), name, color, pass_hash: sha_hex(fresh.as_deref().unwrap_or_default().as_bytes()), state, since: now.clone(), last_at: None, told: false, asks: false, auto: false, auto_sent: vec![] });
                }
            }
            trim_gone(s);
            Ok(s.clone())
        })?;
        Ok(Joined { share, person: who, pass: fresh })
    }

    pub fn rename(&self, sid: &str, person: &str, name: &str) -> Result<Share, Refusal> {
        let name = clean_name(name).map_err(|e| (400, e))?;
        let owner = self.with(|f| f.owner_name.clone().unwrap_or_default());
        self.edit(sid, |s| {
            free_name(s, &owner, &name, Some(person))?;
            let p = s.people.iter_mut().find(|p| p.id == person).ok_or((404, "not found".to_string()))?;
            p.name = name;
            Ok(())
        })
    }

    /// The user lets somebody in who asks. `seen`: the name on the user's page; another one now is refused.
    pub fn let_in(&self, sid: &str, person: &str, seen: &str) -> Result<Share, LetIn> {
        let mut now = None;
        self.edit(sid, |s| {
            let p = s.people.iter_mut().find(|p| p.id == person && p.state == State::Waiting).ok_or((404, "this person isn't asking any more".to_string()))?;
            if p.name != seen {
                now = Some(p.name.clone());
                return Err((409, String::new()));
            }
            p.state = State::In;
            p.auto = false;
            p.asks = false;
            p.since = iso(now_ms());
            Ok(())
        })
        .map_err(|e| now.map_or(LetIn::No(e), LetIn::Renamed))
    }

    /// "Send without asking me" for somebody who is in. Off counts at once, also when it can't be saved.
    pub fn set_auto(&self, sid: &str, person: &str, on: bool) -> Result<Share, Refusal> {
        let set = |s: &mut Share| {
            let p = s.people.iter_mut().find(|p| p.id == person && p.state == State::In).ok_or((404, "this person isn't on the ticket".to_string()))?;
            p.auto = on;
            Ok(())
        };
        if on { self.edit(sid, set) } else { self.shut(sid, set) }
    }

    /// Counts a message that goes by itself, on the disk before it does. Refused at the day's most.
    pub fn count_auto(&self, slug: &str, id: &str, person: &str, now: f64) -> Result<(), Refusal> {
        self.change(|f| {
            let p = f.shares.iter_mut().filter(|s| s.open() && s.profile == slug && s.ticket_id == id).flat_map(|s| s.people.iter_mut()).find(|p| p.id == person && p.state == State::In);
            let p = p.ok_or((404, "this person isn't on the ticket".to_string()))?;
            p.auto_sent.retain(|t| now - at(Some(t)) < DAY_MS);
            if p.auto_full(now) {
                return Err((429, "enough for today".into()));
            }
            p.auto_sent.push(iso(now));
            Ok(())
        })
    }

    /// Moves a person from one of `from` to `to`, outside.
    pub fn put_out(&self, sid: &str, person: &str, from: &[State], to: State) -> Result<Share, Refusal> {
        self.shut(sid, |s| {
            let p = s.people.iter_mut().find(|p| p.id == person && from.contains(&p.state)).ok_or((404, "not found".to_string()))?;
            p.asks = p.state != State::In;
            p.auto = false;
            p.state = to;
            p.since = iso(now_ms());
            // Without this they come back as somebody new.
            s.ask |= to == State::Removed;
            trim_gone(s);
            Ok(())
        })
    }

    /// The keys to tell the user about now, saved as told first: a restart never tells twice. An ended share's too.
    pub fn take_key_alerts(&self) -> Vec<(Share, KeyAlert)> {
        if !self.with(|f| f.shares.iter().any(|s| !s.key_alerts.is_empty())) {
            return vec![];
        }
        let take = |f: &mut File| Ok(f.shares.iter_mut().flat_map(|s| std::mem::take(&mut s.key_alerts).into_iter().map(|a| (s.clone(), a)).collect::<Vec<_>>()).collect());
        self.change(take).unwrap_or_default()
    }

    // ---- files people add ----

    /// Notes a file that was just written. Refused when the share ended or has no room for it.
    pub fn add_upload(&self, sid: &str, name: &str, size: u64) -> Result<(), Refusal> {
        self.edit(sid, |s| {
            s.room(size)?;
            s.uploads.push(Upload { name: name.into(), size, at: iso(now_ms()) });
            Ok(())
        })
        .map(|_| ())
    }

    /// A message holds these files: they stay, and still count.
    pub fn uploads_used(&self, sid: &str, names: &[String]) {
        let holds = |s: &Share| s.id == sid && s.uploads.iter().any(|u| names.contains(&u.name));
        if names.is_empty() || !self.with(|f| f.shares.iter().any(holds)) {
            return;
        }
        for s in self.file.lock().shares.iter_mut().filter(|s| s.id == sid) {
            let (used, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut s.uploads).into_iter().partition(|u| names.contains(&u.name));
            s.uploads = rest;
            s.uploaded += used.iter().map(|u| u.size).sum::<u64>();
        }
        // Not on the disk: the look before a file goes finds the message.
        if let Err((_, e)) = self.save() {
            eprintln!("[share] {e}");
        }
    }

    /// Files no message took in a day, and those of ended shares, by share.
    pub fn uploads_over(&self, now: f64) -> Vec<(Share, Vec<String>)> {
        self.with(|f| {
            f.shares
                .iter()
                .map(|s| (s, s.uploads.iter().filter(|u| !s.open() || now - at(Some(&u.at)) > DAY_MS).map(|u| u.name.clone()).collect::<Vec<_>>()))
                .filter(|(_, names)| !names.is_empty())
                .map(|(s, names)| (s.clone(), names))
                .collect()
        })
    }

    /// These files are gone.
    pub fn uploads_gone(&self, sid: &str, names: &[String]) {
        for s in self.file.lock().shares.iter_mut().filter(|s| s.id == sid) {
            s.uploads.retain(|u| !names.contains(&u.name));
        }
        if let Err((_, e)) = self.save() {
            eprintln!("[share] {e}");
        }
    }

    // ---- who is here ----

    /// The person's page is on screen: the visit. True when it must be saved.
    pub fn visit(&self, sid: &str, person: &str, now: f64) -> bool {
        {
            let mut all = self.presence.lock();
            let p = all.entry((sid.into(), person.into())).or_default();
            p.here = now;
            p.closed = 0.0;
        }
        let mut f = self.file.lock();
        let Some(s) = f.shares.iter_mut().find(|s| s.open() && s.id == sid) else { return false };
        let due = now - at(s.last_visit_at.as_deref()) >= VISIT_EVERY_MS;
        s.last_visit_at = Some(iso(now));
        s.asked_at = None;
        if let Some(p) = s.people.iter_mut().find(|p| p.id == person) {
            p.last_at = Some(iso(now));
        }
        due
    }

    pub fn here(&self, sid: &str, person: &str, now: f64) -> bool {
        self.presence.lock().get(&(sid.to_string(), person.to_string())).is_some_and(|p| now - p.here < HERE_MS && (p.streams > 0 || p.closed == 0.0 || now - p.closed < GONE_MS))
    }

    pub fn stream(&self, sid: &str, person: &str, opened: bool) {
        let mut all = self.presence.lock();
        let p = all.entry((sid.into(), person.into())).or_default();
        if opened {
            p.streams += 1;
        } else {
            p.streams = p.streams.saturating_sub(1);
            if p.streams == 0 {
                p.closed = now_ms();
            }
        }
    }

    /// How many of the person's pages are connected.
    pub fn streams(&self, sid: &str, person: &str) -> u32 {
        self.presence.lock().get(&(sid.to_string(), person.to_string())).map_or(0, |p| p.streams)
    }

    pub fn forget_presence(&self, sid: &str, person: Option<&str>) {
        self.presence.lock().retain(|(s, p), _| s != sid || person.is_some_and(|x| x != p));
    }

    // ---- limits ----

    /// Counts one try. False: `most` were already made within ten minutes.
    pub fn count(&self, what: &'static str, who: &str, most: usize, now: f64) -> bool {
        let mut all = self.counts.lock();
        if all.len() > 4096 {
            all.retain(|_, q| q.back().is_some_and(|t| now - t < WINDOW_MS));
        }
        let q = all.entry((what, who.to_string())).or_default();
        while q.front().is_some_and(|t| now - t >= WINDOW_MS) {
            q.pop_front();
        }
        if q.len() >= most {
            return false;
        }
        q.push_back(now);
        true
    }

    /// Whether `most` were made, without counting this one.
    pub fn full(&self, what: &'static str, who: &str, most: usize, now: f64) -> bool {
        self.counts.lock().get(&(what, who.to_string())).is_some_and(|q| q.iter().filter(|t| now - **t < WINDOW_MS).count() >= most)
    }
}

/// A name nobody on the share has, the user included.
fn free_name(s: &Share, owner: &str, name: &str, but: Option<&str>) -> Result<(), Refusal> {
    let low = name.to_lowercase();
    let taken = owner.to_lowercase() == low || s.people.iter().any(|p| Some(p.id.as_str()) != but && matches!(p.state, State::In | State::Waiting) && p.name.to_lowercase() == low);
    if taken { Err((409, NAME_TAKEN.into())) } else { Ok(()) }
}

fn trim_gone(s: &mut Share) {
    let mut extra = s.people.iter().filter(|p| !matches!(p.state, State::In | State::Waiting)).count().saturating_sub(MAX_GONE);
    s.people.retain(|p| {
        let drop = extra > 0 && !matches!(p.state, State::In | State::Waiting);
        extra -= drop as usize;
        !drop
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("ckshare-{}", random_id(12)));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn secrets_are_kept_as_hashes_in_a_private_file() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp();
        let st = Store::load(&root);
        let (s, secret) = st.create("b", "t1", "Leo", true).unwrap();
        let j = st.join(&s.id, "Maya", None).unwrap();
        let pass = j.pass.unwrap();
        assert!(is_token(&secret) && is_token(&pass) && is_share_id(&s.id));
        let text = std::fs::read_to_string(root.join(FILE)).unwrap();
        assert!(!text.contains(&secret) && !text.contains(&pass) && text.contains(&sha_hex(secret.as_bytes())));
        assert_eq!(std::fs::metadata(root.join(FILE)).unwrap().permissions().mode() & 0o777, 0o600);
        // A restart knows both again.
        let st = Store::load(&root);
        assert!(st.opens(&s.id, &secret).is_some() && st.opens(&s.id, &pass).is_none() && st.opens("0000000000", &secret).is_none());
        assert_eq!(st.holder(&s.id, &pass).unwrap().1.state, State::Waiting);
        // A new link stops the old one; people stay.
        let (_, two) = st.new_link(&s.id).unwrap();
        assert!(st.opens(&s.id, &secret).is_none() && st.opens(&s.id, &two).is_some() && st.holder(&s.id, &pass).is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn joining_names_and_states() {
        let root = temp();
        let st = Store::load(&root);
        let (s, _) = st.create("b", "t1", "Leo", true).unwrap();
        assert_eq!(st.create("b", "t1", "Leo", true).unwrap_err().1, "already");
        assert_eq!(st.join(&s.id, "leo", None).err().unwrap().0, 409);
        assert_eq!(st.join(&s.id, "a\nb", None).err().unwrap().0, 400);
        assert_eq!(st.join(&s.id, &"x".repeat(41), None).err().unwrap().0, 400);
        let m = st.join(&s.id, "Maya", None).unwrap();
        let pass = m.pass.clone().unwrap();
        assert_eq!(st.join(&s.id, "MAYA", None).err().unwrap().0, 409);
        // The same browser changes its name instead of asking twice.
        let again = st.join(&s.id, "Maya B", Some(&pass)).unwrap();
        assert!(again.pass.is_none() && again.person == m.person && again.share.people.len() == 1);
        assert_eq!(st.let_in(&s.id, &m.person, "Maya").unwrap_err(), LetIn::Renamed("Maya B".into()));
        st.let_in(&s.id, &m.person, "Maya B").unwrap();
        assert!(matches!(st.let_in(&s.id, &m.person, "Maya B").unwrap_err(), LetIn::No((404, _))));
        // Without asking everybody is in, but not somebody the user removed.
        st.edit(&s.id, |s| { s.ask = false; Ok(()) }).unwrap();
        let t = st.join(&s.id, "Tom", None).unwrap();
        assert_eq!(t.share.person(&t.person).unwrap().state, State::In);
        assert_ne!(t.share.person(&t.person).unwrap().color, t.share.person(&m.person).unwrap().color);
        assert!(st.put_out(&s.id, &m.person, &[State::In], State::Removed).unwrap().ask);
        let back = st.join(&s.id, "Maya", Some(&pass)).unwrap();
        assert_eq!(back.share.person(&m.person).unwrap().state, State::Waiting);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn sending_without_asking_is_off_for_everyone_who_comes_in() {
        let root = temp();
        let st = Store::load(&root);
        let (s, _) = st.create("b", "t1", "Leo", true).unwrap();
        let m = st.join(&s.id, "Maya", None).unwrap();
        let pass = m.pass.clone().unwrap();
        let auto = || st.share(&s.id).unwrap().person(&m.person).unwrap().auto;
        assert_eq!(st.set_auto(&s.id, &m.person, true).unwrap_err().0, 404);
        st.let_in(&s.id, &m.person, "Maya").unwrap();
        assert!(!auto() && st.set_auto(&s.id, &m.person, true).unwrap().person(&m.person).unwrap().auto);
        // A new name or the link again keeps it; coming back doesn't.
        st.join(&s.id, "Maya B", Some(&pass)).unwrap();
        assert!(auto());
        for to in [State::Left, State::Removed] {
            st.put_out(&s.id, &m.person, &[State::In], to).unwrap();
            st.join(&s.id, "Maya", Some(&pass)).unwrap();
            assert!(!auto());
            let _ = st.let_in(&s.id, &m.person, "Maya");
            assert!(!auto());
            st.set_auto(&s.id, &m.person, true).unwrap();
        }
        // On needs the disk, off doesn't.
        std::fs::create_dir(root.join("shares.json.tmp")).unwrap();
        st.set_auto(&s.id, &m.person, false).unwrap();
        assert!(!auto() && st.unsaved() && st.set_auto(&s.id, &m.person, true).unwrap_err().0 == 500 && !auto());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_day_has_a_most_of_messages_by_themselves() {
        let root = temp();
        let s = Store::load(&root);
        let (share, _) = s.create("b", "t_1", "Leo", false).unwrap();
        let p = s.join(&share.id, "Maya", None).unwrap().person;
        let now = now_ms();
        for i in 0..AUTO_MAX {
            s.count_auto("b", "t_1", &p, now + i as f64).unwrap();
        }
        let full = |s: &Store, now: f64| s.share(&share.id).unwrap().person(&p).unwrap().auto_full(now);
        assert!(full(&s, now + 1000.0) && s.count_auto("b", "t_1", &p, now + 1000.0).is_err());
        // After a restart too, until the first ones are a day old; the list never grows past the most.
        let s = Store::load(&root);
        assert!(full(&s, now + 1000.0) && !full(&s, now + DAY_MS));
        s.count_auto("b", "t_1", &p, now + DAY_MS + 10.0).unwrap();
        assert!(s.share(&share.id).unwrap().person(&p).unwrap().auto_sent.len() < AUTO_MAX);
        assert!(s.count_auto("b", "t_2", &p, now).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn what_cant_be_saved_takes_access_away_but_never_gives_it() {
        let root = temp();
        let st = Store::load(&root);
        st.change(|f| { f.address = Some(Address { hostname: "x.dev".into(), dns_record_id: Some("r".into()), open: true, closes_at: None }); Ok(()) }).unwrap();
        let (a, _) = st.create("b", "t1", "Leo", true).unwrap();
        let m = st.join(&a.id, "Maya", None).unwrap();
        std::fs::create_dir(root.join("shares.json.tmp")).unwrap();
        // Coming in and sharing: refused, and nothing of it stays in memory.
        assert!(matches!(st.let_in(&a.id, &m.person, "Maya").unwrap_err(), LetIn::No((500, _))));
        assert_eq!(st.share(&a.id).unwrap().person(&m.person).unwrap().state, State::Waiting);
        assert!(st.create("b", "t2", "Leo", true).is_err() && st.open_shares().len() == 1 && !st.unsaved());
        // Ending counts.
        assert_eq!(st.end("stopped", |_| true).len(), 1);
        assert!(st.unsaved() && st.open_shares().is_empty());
        let now = now_ms();
        assert!(st.alert_due(now).is_none() && !st.save_again(now + 5000.0) && st.alert_due(now + 5000.0) == Some(false) && st.alert_due(now + 9000.0).is_none());
        // The address is still known, also to the command line; a restart has nothing open.
        assert_eq!(open_host_on_disk(&root).as_deref(), Some("x.dev"));
        let again = Store::load(&root);
        assert!(again.unsaved() && again.open_shares().is_empty() && again.all().address.unwrap().closes_at.is_some());
        assert!(again.alert_due(now) == Some(true) && again.alert_due(now + 9000.0).is_none());
        std::fs::remove_dir(root.join("shares.json.tmp")).unwrap();
        assert!(again.save_again(now + 9000.0) && !again.unsaved() && !root.join(ASIDE).exists());
        assert!(Store::load(&root).open_shares().is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn uploads_share_one_total() {
        let root = temp();
        let st = Store::load(&root);
        let (s, _) = st.create("b", "t1", "Leo", false).unwrap();
        st.add_upload(&s.id, "a", UPLOADS_MAX - 10).unwrap();
        assert_eq!(st.add_upload(&s.id, "b", 11).unwrap_err().0, 413);
        st.uploads_used(&s.id, &["a".into()]);
        assert!(st.share(&s.id).unwrap().uploads.is_empty() && st.add_upload(&s.id, "b", 11).is_err());
        st.add_upload(&s.id, "c", 10).unwrap();
        assert!(st.uploads_over(now_ms()).is_empty() && st.uploads_over(now_ms() + 1.1 * DAY_MS)[0].1 == ["c"]);
        st.end("stopped", |_| true);
        assert_eq!(st.uploads_over(now_ms())[0].1, ["c"]);
        st.uploads_gone(&s.id, &["c".into()]);
        assert!(st.uploads_over(now_ms()).is_empty() && st.add_upload(&s.id, "d", 1).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn ends_goes_quiet_and_is_swept() {
        let root = temp();
        let st = Store::load(&root);
        st.change(|f| { f.address = Some(Address { hostname: "x.dev".into(), dns_record_id: Some("r".into()), open: true, closes_at: None }); Ok(()) }).unwrap();
        let (a, _) = st.create("b", "t1", "Leo", true).unwrap();
        let (b, _) = st.create("b", "t2", "Leo", true).unwrap();
        let now = now_ms();
        assert!(!st.share(&a.id).unwrap().quiet(now) && st.share(&a.id).unwrap().quiet(now + DAY_MS * 1.1));
        assert!(st.overdue(now + DAY_MS * 6.9).is_empty() && st.overdue(now + DAY_MS * 7.1).len() == 2);
        assert_eq!(st.end("done", |s| s.id == a.id).len(), 1);
        assert_eq!(st.all().address.unwrap().closes_at, None);
        assert_eq!(open_host_on_disk(&root).as_deref(), Some("x.dev"));
        st.end("stopped", |s| s.id == b.id);
        assert!(st.all().address.unwrap().closes_at.is_some());
        assert!(!st.sweep(now) && st.sweep(now + DAY_MS * 1.1) && st.all().shares.is_empty());
        for i in 0..MAX_OPEN {
            st.create("b", &format!("n{i}"), "Leo", true).unwrap();
        }
        assert_eq!(st.create("b", "more", "Leo", true).unwrap_err().1, "too-many");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn here_follows_the_page_and_its_stream() {
        let root = temp();
        let st = Store::load(&root);
        let (s, _) = st.create("b", "t1", "Leo", false).unwrap();
        let now = now_ms();
        assert!(!st.here(&s.id, "p", now));
        st.stream(&s.id, "p", true);
        assert!(st.visit(&s.id, "p", now) && !st.visit(&s.id, "p", now + 1000.0));
        assert!(st.here(&s.id, "p", now + 60_000.0) && !st.here(&s.id, "p", now + 95_000.0));
        st.stream(&s.id, "p", false);
        assert!(st.here(&s.id, "p", now + 1000.0) && !st.here(&s.id, "p", now + 20_000.0));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn limits_count_in_ten_minutes() {
        let root = temp();
        let st = Store::load(&root);
        for i in 0..5 {
            assert!(st.count("join", "a", 5, i as f64));
        }
        assert!(!st.count("join", "a", 5, 10.0) && st.count("join", "b", 5, 10.0) && st.full("join", "a", 5, 10.0));
        assert!(st.count("join", "a", 5, WINDOW_MS + 1.0));
        let _ = std::fs::remove_dir_all(root);
    }
}

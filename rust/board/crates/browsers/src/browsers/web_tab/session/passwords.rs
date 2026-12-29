//! The user's saved logins on a page of theirs: the list at the field they tapped, filling the one they picked, and "Save
//! password?" after a sign-in with a new one. The window hears names and sites only (`saved.rs`); a password is a
//! `Secret` on its way between Chrome and the page, and is let go as soon as it is filled, saved or turned down.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::time::Instant;

use super::super::page::{Page, Place};
use super::super::saved::{self, Login};
use super::super::secret::{self, Print, Secret, Way};
use super::{Ev, Session, rect};
use crate::browsers::sign_in::{self, ByAddress, PageSignIn};

/// Names are read again after this long: another of the user's browsers may have saved one.
const KNOWN: Duration = Duration::from_secs(60);
/// And after this long when they couldn't be read, as while Chrome writes them.
const UNREAD: Duration = Duration::from_secs(2);
/// The cursor the user's tap or Tab brings to a field arrives within this.
const ARRIVES: Duration = Duration::from_millis(1200);
/// A sign-in shows within this whether it worked; what was typed is forgotten then.
const TRIED: Duration = Duration::from_secs(60);
/// How long the question stands before what was typed is forgotten.
const ASKED: Duration = Duration::from_secs(300);
/// Looks, a second apart, without a password field before a sign-in counts as done: on another page, and on the same one,
/// which may only be busy.
const LOOKS: (u32, u32) = (2, 4);
/// So many logins with the name just used are compared, each in a helper tab.
const SAME_NAME: usize = 3;

const MOVED: &str = "The page changed meanwhile, so nothing was filled in. Tap the field to try again.";
const NOT_FILLED: &str = "The saved password couldn't be filled in. You can type it by hand.";
const SAVED: &str = "Password saved.";
const UPDATED: &str = "Password updated.";
const NOT_SAVED: &str = "The password couldn't be saved. It is still the one you typed on the page.";
const NEVER: &str = "You won't be asked for this site again.";

/// What stood in a login when the user sent it.
pub struct Typed {
    pub origin: String,
    pub name: String,
    pub secret: Option<Secret>,
    pub place: Option<Place>,
}

impl Typed {
    /// `ck.typed()`'s answer.
    pub fn of(v: &Value, place: Option<Place>) -> Option<Typed> {
        let s = |k: &str| v[k].as_str().unwrap_or("");
        let origin = saved::origin_of(s("origin"));
        (!origin.is_empty()).then(|| Typed { origin, name: s("user").to_string(), secret: Secret::new(s("password")), place })
    }
}

/// The field the list stands at.
struct Field {
    mark: String,
    origin: String,
    at: Value,
}

struct Tried {
    typed: Typed,
    secret: Secret,
    since: Instant,
    target: String,
    /// The page it was sent from (`Tab::pages`).
    page: u64,
    looks: u32,
}

pub struct Offer {
    login: Login,
    secret: Secret,
    update: bool,
}

pub enum Fill {
    Done(Option<Secret>),
    Moved,
    Failed,
}

pub struct Passwords {
    way: Way,
    /// The names of an address, and until when they count.
    known: HashMap<String, (Instant, Vec<Login>)>,
    /// Every login a list had. A row's id is its place here, so a tap means the login that was seen, however the list changed.
    listed: Vec<Login>,
    /// The address whose names are being read.
    reading: Option<String>,
    /// The user went to a field: which time that was, and until when the page may bring the cursor there.
    went: (u64, Option<Instant>),
    field: Option<Field>,
    /// Counts the lists shown, so a tap on an old one picks nothing; and the `went` it was for.
    shown: (u64, u64),
    said: Value,
    filling: bool,
    /// The user typed on this page: only then is a login looked at when they send it.
    pub typed_here: bool,
    /// The name given on the first page of two.
    before: Option<(String, String)>,
    /// What the board filled in itself: nothing to save. Only a print of the password is kept.
    filled: Option<(String, Print)>,
    tried: Option<Tried>,
    looking: bool,
    offer: Option<(String, Instant, Offer)>,
    asked: u64,
}

fn no_list() -> Value {
    json!({ "t": "logins", "list": [] })
}

impl Passwords {
    pub fn new(way: Way) -> Passwords {
        Passwords {
            way,
            known: HashMap::new(),
            listed: Vec::new(),
            reading: None,
            went: (0, None),
            field: None,
            shown: (0, 0),
            said: no_list(),
            filling: false,
            typed_here: false,
            before: None,
            filled: None,
            tried: None,
            looking: false,
            offer: None,
            asked: 0,
        }
    }

    fn names(&self) -> &[Login] {
        self.field.as_ref().and_then(|f| self.known.get(&f.origin)).map_or(&[], |(_, l)| l.as_slice())
    }
}

/// Where the field is, in shares of the picture: `last` counts from its own frame, whose place `first` tells.
fn place_at(first: &Value, last: &Value) -> Value {
    let n = |v: &Value, k: &str| v[k].as_f64().unwrap_or(0.0);
    let (at, w, h) = (&last["login"]["at"], n(first, "w").max(1.0), n(first, "h").max(1.0));
    let (x, y) = if first["frame"] == json!(true) { (n(&first["at"], "x"), n(&first["at"], "y")) } else { (0.0, 0.0) };
    rect(&json!({ "x": (x + n(at, "x")) / w, "y": (y + n(at, "y")) / h, "w": n(at, "w") / w, "h": n(at, "h") / h }))
}

impl Session<'_> {
    // ---- The list at the field

    /// The user tapped, or went on with Tab.
    pub(super) fn went_to_field(&mut self) {
        self.pw.went = (self.pw.went.0 + 1, Some(Instant::now() + ARRIVES));
    }

    /// The user writes themselves: the list goes until they tap a field again.
    pub(super) fn writes(&mut self) {
        self.pw.went.1 = None;
        self.close_list();
    }

    pub(super) fn close_list(&mut self) {
        self.pw.field = None;
        self.say_list();
    }

    /// What the page says about the field with the cursor. A list opens only where the user went, never by itself.
    pub(super) fn login_field(&mut self, first: &Value, last: &Value) {
        let l = &last["login"];
        let (mark, origin) = (l["mark"].as_str().unwrap_or(""), l["origin"].as_str().map(saved::origin_of).unwrap_or_default());
        // A frame of another site gets nothing, whatever is saved for it.
        if mark.is_empty() || !saved::same_site(&saved::origin_of(&self.top().url), &origin) {
            return self.close_list();
        }
        let at = place_at(first, last);
        let new = self.pw.went.1.is_some_and(|t| t > Instant::now()) && self.pw.shown.1 != self.pw.went.0;
        match &mut self.pw.field {
            Some(f) if f.mark == mark && !new => f.at = at,
            _ if new || self.pw.went.1.is_some_and(|t| t > Instant::now()) => {
                self.pw.shown = (self.pw.shown.0 + 1, self.pw.went.0);
                self.pw.field = Some(Field { mark: mark.into(), origin: origin.clone(), at });
            }
            Some(_) => return self.close_list(),
            None => return,
        }
        self.read_names(origin);
        self.say_list();
    }

    fn read_names(&mut self, origin: String) {
        if self.pw.reading.as_ref() == Some(&origin) || self.pw.known.get(&origin).is_some_and(|(until, _)| *until > Instant::now()) {
            return;
        }
        let Ok(folder) = self.pw.way.bb.folder(&self.pw.way.browser) else { return };
        self.pw.reading = Some(origin.clone());
        self.beside(async move {
            let list = saved::names(&folder, &origin).await;
            Some(Ev::Names(origin, list))
        });
    }

    pub(super) fn names_read(&mut self, origin: String, list: Option<Vec<Login>>) {
        if self.pw.reading.as_ref() == Some(&origin) {
            self.pw.reading = None;
        }
        let now = Instant::now();
        self.pw.known.retain(|_, (until, _)| *until > now);
        self.pw.known.insert(origin, (now + if list.is_some() { KNOWN } else { UNREAD }, list.unwrap_or_default()));
        self.say_list();
    }

    fn say_list(&mut self) {
        let new: Vec<Login> = self.pw.names().iter().filter(|l| !self.pw.listed.contains(l)).cloned().collect();
        self.pw.listed.extend(new);
        let list = self.pw.names();
        let v = match &self.pw.field {
            Some(f) if !list.is_empty() && !self.pw.filling => {
                let n = self.pw.shown.0;
                let rows: Vec<Value> = list
                    .iter()
                    .filter_map(|l| Some((self.pw.listed.iter().position(|x| x == l)?, l)))
                    // The site only where it isn't the one the list is for.
                    .map(|(i, l)| json!({ "id": format!("{n}.{i}"), "name": l.name, "site": if l.origin == f.origin { String::new() } else { saved::shown(&l.origin) } }))
                    .collect();
                json!({ "t": "logins", "n": n, "rect": f.at, "site": saved::shown(&f.origin), "account": list.iter().all(|l| l.account), "list": rows })
            }
            _ => no_list(),
        };
        if v != self.pw.said {
            self.say(&v);
            self.pw.said = v;
        }
    }

    /// The user picked a login.
    pub(super) fn pick_login(&mut self, m: &Value) {
        let Some((n, i)) = m["id"].as_str().and_then(|s| s.split_once('.')).and_then(|(n, i)| Some((n.parse::<u64>().ok()?, i.parse::<usize>().ok()?))) else { return };
        if self.pw.filling || n != self.pw.shown.0 || !self.top().ok || self.needs.is_some() || self.open_question().is_some() || self.view.held {
            return;
        }
        let (Some(f), Some(login)) = (&self.pw.field, self.pw.listed.get(i).filter(|l| self.pw.names().contains(l)).cloned()) else { return };
        // Asked again here: the list and the login come from two different moments.
        if !saved::same_site(&f.origin, &login.origin) {
            return;
        }
        let (mark, origin) = (f.mark.clone(), f.origin.clone());
        self.pw.filling = true;
        self.pw.went.1 = None;
        self.say_list();
        let (page, way) = (self.top().page.clone(), self.pw.way.clone());
        self.beside(async move {
            let how = fill(&page, &way, &mark, &origin, &login).await;
            Some(Ev::Filled(page.target.clone(), login, how))
        });
    }

    pub(super) fn login_filled(&mut self, target: &str, login: Login, how: Fill) {
        self.pw.filling = false;
        match how {
            Fill::Done(secret) => {
                self.pw.before = Some((login.origin.clone(), login.name.clone()));
                if let Some(s) = secret {
                    self.pw.filled = s.print().map(|p| (login.name, p));
                }
            }
            Fill::Moved => self.note(MOVED),
            Fill::Failed => self.note(NOT_FILLED),
        }
        self.close_list();
        if self.is_top(target) {
            self.look_again();
        }
    }

    /// Another page stands in front.
    pub(super) fn passwords_moved_on(&mut self) {
        self.pw.went.1 = None;
        self.pw.typed_here = false;
        self.close_list();
    }

    // ---- "Save password?"

    /// The user goes elsewhere themselves: that is no sign-in that worked.
    pub(super) fn forget_try(&mut self) {
        self.pw.tried = None;
    }

    /// The user sent a login they typed; None: they followed a link instead.
    pub(super) fn sent(&mut self, target: &str, typed: Option<Typed>) {
        let Some(mut typed) = typed else { return self.forget_try() };
        let Some(tab) = self.tabs.iter().find(|t| t.page.target == target) else { return };
        if !saved::same_site(&saved::origin_of(&tab.url), &typed.origin) {
            return;
        }
        let page = tab.pages;
        let Some(secret) = typed.secret.take() else {
            self.pw.before = Some((typed.origin, typed.name));
            return;
        };
        if typed.name.is_empty()
            && let Some((origin, name)) = &self.pw.before
            && saved::same_site(origin, &typed.origin)
        {
            typed.name = name.clone();
        }
        if self.pw.filled.as_ref().is_some_and(|(n, p)| *n == typed.name && p.is_of(&secret)) || self.pw.offer.as_ref().is_some_and(|(_, _, o)| o.login.name == typed.name && o.secret == secret) {
            return self.forget_try();
        }
        self.pw.tried = Some(Tried { typed, secret, since: Instant::now(), target: target.into(), page, looks: 0 });
    }

    /// Each second: whether the sign-in just sent worked, by whether a password is still asked for.
    pub(super) fn look_at_try(&mut self) {
        if self.pw.offer.as_ref().is_some_and(|(_, at, _)| at.elapsed() > ASKED) {
            self.close_offer();
        }
        if self.pw.tried.as_ref().is_some_and(|t| t.since.elapsed() > TRIED) {
            self.pw.tried = None;
        }
        let (top, Some(tried)) = (self.top(), &self.pw.tried) else { return };
        if self.pw.looking || top.loading || !top.ok || self.needs.is_some() || self.open_question().is_some() {
            return;
        }
        let page = top.page.clone();
        // A form in a frame of its own: the page around it doesn't see into it.
        let frame = tried.typed.place.clone().filter(|p| tried.target == page.target && p.frame != page.target);
        self.pw.looking = true;
        self.beside(async move {
            let Ok(v) = page.call("asks", &[]).await else { return Some(Ev::Asks(None)) };
            let mut asks = v == json!(true);
            if let Some(f) = frame.filter(|_| !asks) {
                asks = match page.run_in(&f, "asks").await {
                    Ok(v) => v == json!(true),
                    // A frame that is there and doesn't answer may well still ask.
                    Err(_) if page.has_frame(&f.frame).await => return Some(Ev::Asks(None)),
                    Err(_) => false,
                };
            }
            Some(Ev::Asks(Some(asks)))
        });
    }

    pub(super) fn looked(&mut self, asks: Option<bool>) {
        self.pw.looking = false;
        let (Some(asks), Some(tried)) = (asks, &self.pw.tried) else { return };
        let top = self.tabs.last().expect("a tab");
        let moved = top.page.target != tried.target || top.pages != tried.page;
        let refused = moved && (top.status >= 400 || matches!(sign_in::classify_by_address(&top.url, ""), Some(ByAddress::Known(PageSignIn::Out))));
        if asks || refused {
            // Another page that asks again says no. On the same one the answer may still be on its way.
            if moved {
                self.pw.tried = None;
            } else if let Some(t) = &mut self.pw.tried {
                t.looks = 0;
            }
            return;
        }
        let enough = if moved { LOOKS.0 } else { LOOKS.1 };
        let Some(t) = &mut self.pw.tried else { return };
        t.looks += 1;
        if t.looks < enough {
            return;
        }
        let Some(Tried { typed, secret, .. }) = self.pw.tried.take() else { return };
        let way = self.pw.way.clone();
        self.beside(async move { offer(&way, typed, secret).await.map(Ev::Offer) });
    }

    pub(super) fn offer_came(&mut self, o: Offer) {
        self.close_offer();
        self.pw.asked += 1;
        self.pw.offer = Some((format!("s{}", self.pw.asked), Instant::now(), o));
        self.say_offer();
    }

    fn say_offer(&mut self) {
        let Some((id, _, o)) = &self.pw.offer else { return };
        let v = json!({ "t": "save", "id": id, "site": saved::shown(&o.login.origin), "name": o.login.name, "update": o.update, "account": o.login.account });
        self.say(&v);
    }

    fn close_offer(&mut self) {
        if self.pw.offer.take().is_some() {
            self.say(&json!({ "t": "save", "id": null }));
        }
    }

    pub(super) fn answer_offer(&mut self, m: &Value) {
        let Some((_, _, o)) = self.pw.offer.take_if(|(id, _, _)| m["id"] == json!(id)) else { return };
        let way = self.pw.way.clone();
        match m["do"].as_str() {
            Some("save") => self.beside(async move {
                let ok = secret::save(&way, &o.login, &o.secret, o.update).await;
                Some(Ev::Saved(if !ok { NOT_SAVED } else if o.update { UPDATED } else { SAVED }))
            }),
            Some("never") => self.beside(async move {
                let folder = way.bb.folder(&way.browser).ok()?;
                let done = tokio::task::spawn_blocking(move || saved::never_again(&folder, &o.login.origin)).await;
                matches!(done, Ok(Ok(()))).then_some(Ev::Saved(NEVER))
            }),
            _ => {}
        }
    }

    pub(super) fn password_saved(&mut self, text: &'static str) {
        self.pw.known.clear();
        self.note(text);
    }

    /// The window came back.
    pub(super) fn say_passwords_again(&mut self) {
        self.pw.said = Value::Null;
        self.say_list();
        self.say_offer();
    }
}

/// The page is asked before and at the moment of filling: it, its address and the field must still be the ones the list
/// was for. The password goes to that one frame's script and nowhere else.
async fn fill(page: &Arc<Page>, way: &Way, mark: &str, origin: &str, login: &Login) -> Fill {
    let Some(hold) = page.hold(&[json!(mark), json!(origin)]).await else { return Fill::Moved };
    let secret = if hold.password {
        match secret::fetch(way, login).await {
            Some(s) => Some(s),
            None => return Fill::Failed,
        }
    } else {
        None
    };
    let password = secret.as_ref().map_or(Value::Null, Secret::tell);
    if page.sign_in(&hold, &[json!(mark), json!(origin), json!(login.name), password]).await { Fill::Done(secret) } else { Fill::Moved }
}

#[derive(Debug, PartialEq)]
enum Against {
    Saved,
    Changed,
    /// At another address of the owner the same name may be another login: that one stays as it is.
    Another,
}

/// A saved login with the name just used at `origin`, and whether it has the password just used.
fn compared(saved: &Login, origin: &str, same: bool) -> Against {
    match same {
        true => Against::Saved,
        false if saved.origin == origin => Against::Changed,
        false => Against::Another,
    }
}

/// What to ask after a sign-in that worked: nothing when it is saved already, or never for this site.
async fn offer(way: &Way, typed: Typed, secret: Secret) -> Option<Offer> {
    let folder = way.bb.folder(&way.browser).ok()?;
    // What can't be read may be a "never", or a login that is there.
    if saved::never(&folder, &typed.origin).await? {
        return None;
    }
    for login in saved::names(&folder, &typed.origin).await?.into_iter().filter(|l| l.name == typed.name).take(SAME_NAME) {
        // Which password is saved is known to Chrome only. When it doesn't say, nothing is asked: it may be the same.
        let old = secret::fetch(way, &login).await?;
        match compared(&login, &typed.origin, old == secret) {
            Against::Saved => return None,
            Against::Changed => return Some(Offer { login, secret, update: true }),
            Against::Another => {}
        }
    }
    let account = secret::goes_to_account(way).await?;
    Some(Offer { login: Login { origin: typed.origin, name: typed.name, account }, secret, update: false })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_field_in_a_frame_counts_from_the_page() {
        let last = json!({ "login": { "at": { "x": 10, "y": 20, "w": 100, "h": 40 } } });
        assert_eq!(place_at(&json!({ "w": 1000, "h": 500 }), &last), json!({ "x": 0.01, "y": 0.04, "w": 0.1, "h": 0.08 }));
        assert_eq!(place_at(&json!({ "w": 1000, "h": 500, "frame": true, "at": { "x": 90, "y": 80 } }), &last), json!({ "x": 0.1, "y": 0.2, "w": 0.1, "h": 0.08 }));
    }

    #[test]
    fn a_login_of_another_address_is_never_updated() {
        let nas = Login { origin: "https://nas.example.com".into(), name: "admin".into(), account: true };
        assert_eq!(compared(&nas, "https://router.example.com", false), Against::Another);
        assert_eq!(compared(&nas, "https://router.example.com", true), Against::Saved);
        assert_eq!(compared(&nas, "https://nas.example.com", false), Against::Changed);
    }

    #[test]
    fn what_was_typed_counts_only_with_an_address() {
        assert!(Typed::of(&json!({ "origin": "null", "user": "a", "password": "b" }), None).is_none());
        assert!(Typed::of(&Value::Null, None).is_none());
        let t = Typed::of(&json!({ "origin": "https://shop.example.com", "user": "a", "password": "" }), None).unwrap();
        assert!(t.secret.is_none() && t.name == "a");
    }
}

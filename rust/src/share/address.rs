//! The address shared tickets are at (`leo-share.example.com`): a second name on the board's own Cloudflare tunnel,
//! sent to the share port. Made with the first share, off again a day after the last one; its DNS record stays until
//! the board's web address is turned off or another name is chosen. A record the board didn't make is never touched.
//!
//! Cloudflare calls run one at a time with the web address's setup (`CfSetup::begin_wait`), since both write the
//! tunnel's whole list. No lock is held across them.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ckanban_core::time::{iso, now_ms, parse_date};
use parking_lot::Mutex;
use serde_json::{Value, json};

use super::Shares;
use super::store::{Address, Store};
use crate::outside::cloudflare::api::{ApiError, SHARE_COMMENT, tunnel_target};
use crate::outside::cloudflare::settings::{CfSettings, valid_host};

/// Good answers in a row before people get the address: right after a change some of Cloudflare's servers still say no.
const GOOD: u32 = 3;
/// Not reached from outside this long after it was made: the user is told.
const SLOW_MS: f64 = 180_000.0;

#[derive(Clone, Copy, PartialEq, Debug, Default)]
enum Reach {
    #[default]
    Unknown,
    Opening,
    Open,
    Failed,
}

#[derive(Default)]
struct Now {
    reach: Reach,
    error: Option<String>,
    /// When to try again after a failure, and how often it failed.
    retry_at: f64,
    fails: u32,
    /// One look from outside runs at a time; a newer one ends the older.
    look: u64,
    /// Another program has the share port.
    lost: bool,
}

#[derive(Default)]
pub struct AddressState {
    now: Mutex<Now>,
    working: AtomicBool,
}

/// Why a share can't have its address: the answer's `code`, the words, and the name in the way.
#[derive(Debug, Clone, PartialEq)]
pub struct Trouble {
    pub code: &'static str,
    pub message: String,
    pub hostname: Option<String>,
}

fn trouble(code: &'static str, message: impl Into<String>) -> Trouble {
    Trouble { code, message: message.into(), hostname: None }
}

fn cloudflare(what: &str, e: ApiError) -> Trouble {
    trouble("cloudflare", format!("Cloudflare failed while {what}: {}", e.message))
}

/// `leo.ckanban.dev` gives `leo-share.ckanban.dev`; the domain itself gives `share.<domain>`.
fn default_name(s: &CfSettings) -> String {
    match s.hostname.split_once('.') {
        Some((first, rest)) if s.hostname != s.zone_name && first.len() <= 57 => format!("{first}-share.{rest}"),
        _ => format!("share.{}", s.zone_name),
    }
}

fn under(host: &str, s: &CfSettings) -> bool {
    !s.zone_name.is_empty() && host.strip_suffix(&s.zone_name).is_some_and(|p| p.ends_with('.') && p.len() > 1) && host != s.hostname
}

/// The name shares use now: the one saved while it fits the board's domain, else the usual one.
fn name_for(store: &Store, s: &CfSettings) -> String {
    store.with(|f| f.address.as_ref().map(|a| a.hostname.clone())).filter(|h| valid_host(h) && under(h, s)).unwrap_or_else(|| default_name(s))
}

impl Shares {
    fn web_address(&self) -> Option<CfSettings> {
        self.cf.ready().ok()
    }

    /// The host requests must name; None while there is no address.
    pub fn hostname(&self) -> Option<String> {
        self.store.with(|f| f.address.as_ref().filter(|a| a.open).map(|a| a.hostname.clone()))
    }

    /// `ShareAddress`.
    pub fn address_view(&self) -> Value {
        let Some(s) = self.web_address() else { return json!({ "state": "none", "hostname": null }) };
        let mut v = json!({ "state": "ready", "hostname": name_for(&self.store, &s) });
        if self.store.with(|f| f.shares.iter().any(|x| x.open())) {
            let now = self.address.now.lock();
            v["state"] = json!(match now.reach {
                Reach::Open => "open",
                Reach::Failed => "failed",
                Reach::Unknown | Reach::Opening => "opening",
            });
            if let Some(e) = &now.error {
                v["error"] = json!(e);
            }
        }
        v
    }

    fn set_address(&self, f: impl FnOnce(&mut Address)) -> Result<(), Trouble> {
        self.store
            .change(|all| {
                f(all.address.get_or_insert_default());
                Ok(())
            })
            .map_err(|(_, e)| trouble("cloudflare", e))
    }

    /// The tunnel's list doesn't hold the name any more.
    fn shut_address(&self) {
        let _ = self.store.close(|f| {
            f.address.get_or_insert_default().open = false;
            Ok(())
        });
    }

    /// Makes the address lead to the share port. Quick when it does already.
    pub async fn open_address(self: &Arc<Self>) -> Result<(), Trouble> {
        let Some(setup) = self.setup() else { return Err(trouble("no-address", "the board is still starting; try again in a moment")) };
        let no_address = || trouble("no-address", "Set up the board's web address first: Settings, Phone access.");
        if self.web_address().is_none() {
            return Err(no_address());
        }
        if let Some(g) = self.gate.get()
            && !g.listen()
        {
            return Err(trouble("port", g.taken()));
        }
        if self.store.with(|f| f.address.as_ref().is_some_and(|a| a.open && a.dns_record_id.is_some())) {
            self.look_from_outside(false);
            return Ok(());
        }
        let _one = setup.begin_wait().await.map_err(|e| trouble("cloudflare", e))?;
        let Some(s) = self.web_address() else { return Err(no_address()) };
        let Some(cf) = setup.cloudflare() else { return Err(trouble("cloudflare", "No Cloudflare key is saved. Save it in Settings, Phone access.")) };
        let host = name_for(&self.store, &s);
        let had = self.store.with(|f| f.address.clone()).unwrap_or_default();
        let target = tunnel_target(&s.tunnel_id);
        let records = cf.records(&s.zone_id, &host).await.map_err(|e| cloudflare("reading the address", e))?;
        // Ours: the one saved, or one with the board's own comment (a stop before its id was saved).
        let ours = |r: &&crate::outside::cloudflare::api::Record| r.kind == "CNAME" && (had.dns_record_id.as_deref() == Some(&r.id) || (r.comment == SHARE_COMMENT && r.content == target));
        let mine = records.iter().find(ours).cloned();
        if let Some(other) = records.iter().find(|r| mine.as_ref().is_none_or(|m| m.id != r.id)) {
            return Err(Trouble {
                code: "name-taken",
                message: format!("{host} already has a DNS record ({}) that the board didn't make, so the board leaves it alone.", other.kind),
                hostname: Some(host),
            });
        }
        // Saved before the list is written: any other writer of it keeps the name from here on.
        self.set_address(|a| {
            a.hostname = host.clone();
            a.dns_record_id = mine.as_ref().map(|m| m.id.clone());
            a.open = true;
        })?;
        let made = async {
            setup.route(&cf, &s).await.map_err(|e| cloudflare("pointing the address at the board", e))?;
            match &mine {
                Some(m) if m.content == target => Ok(m.id.clone()),
                m => cf.share_cname(&s.zone_id, m.as_ref().map(|m| m.id.as_str()), &host, &s.tunnel_id).await.map_err(|e| cloudflare("making the address", e)),
            }
        }
        .await;
        match made {
            Ok(id) if !id.is_empty() => {
                self.set_address(|a| a.dns_record_id = Some(id))?;
                eprintln!("[share] https://{host} leads to the share port");
                self.look_from_outside(true);
                Ok(())
            }
            other => {
                self.shut_address();
                let _ = setup.route_with(&cf, &s, None).await;
                Err(other.err().unwrap_or_else(|| trouble("cloudflare", "Cloudflare made the address but sent no id")))
            }
        }
    }

    /// The address leads nowhere again; its DNS record stays. `lost`: also while something is shared, since the share
    /// port isn't the board's now.
    async fn close_address(self: &Arc<Self>, lost: bool) -> Result<(), String> {
        let Some(setup) = self.setup() else { return Err("the board is still starting".into()) };
        let _one = setup.begin_wait().await?;
        // A share made while this waited keeps it.
        let still = |f: &super::store::File| f.shares.iter().any(|s| s.open());
        let shut = |f: &super::store::File| !f.address.as_ref().is_some_and(|a| a.open);
        let keep = if lost { self.gate.get().is_some_and(|g| g.sync()) } else { self.store.with(still) };
        if keep || self.store.with(shut) {
            return Ok(());
        }
        let (Some(s), Some(cf)) = (self.web_address(), setup.cloudflare()) else { return Err("the web address isn't on".into()) };
        // The name goes from the list first, whether or not that can be saved; a stop in between is caught at the next
        // look, which still finds it open.
        setup.route_with(&cf, &s, None).await.map_err(|e| e.message)?;
        self.shut_address();
        eprintln!("[share] the address is closed; {}", if lost { "another program has the share port" } else { "nothing was shared for a day" });
        Ok(())
    }

    /// `POST /api/shares/address`: the name for the next share. The old name's record goes when the board made it.
    pub async fn choose_address(self: &Arc<Self>, raw: &str) -> Result<(), (u16, Trouble)> {
        let Some(s) = self.web_address() else { return Err((409, trouble("no-address", "Set up the board's web address first: Settings, Phone access."))) };
        let host = raw.trim().trim_start_matches("https://").trim_end_matches('/').to_ascii_lowercase();
        let one_label = host.strip_suffix(&s.zone_name).is_some_and(|p| p.strip_suffix('.').is_some_and(|l| !l.is_empty() && !l.contains('.')));
        if !valid_host(&host) || !under(&host, &s) || !one_label {
            return Err((400, trouble("name", format!("Type one name under {}, such as share.{}", s.zone_name, s.zone_name))));
        }
        let Some(setup) = self.setup() else { return Err((409, trouble("cloudflare", "the board is still starting; try again in a moment"))) };
        let _one = setup.begin_wait().await.map_err(|e| (409, trouble("cloudflare", e)))?;
        if self.store.with(|f| f.shares.iter().any(|x| x.open())) {
            return Err((409, trouble("shared", "Stop sharing first; then the address can change.")));
        }
        let had = self.store.with(|f| f.address.clone()).unwrap_or_default();
        if had.hostname == host {
            return Ok(());
        }
        let Some(cf) = setup.cloudflare() else { return Err((409, trouble("cloudflare", "No Cloudflare key is saved. Save it in Settings, Phone access."))) };
        let bad = |e: ApiError| (409, cloudflare("changing the address", e));
        if !cf.records(&s.zone_id, &host).await.map_err(bad)?.is_empty() {
            return Err((409, Trouble { code: "name-taken", message: format!("{host} already has a DNS record that the board didn't make."), hostname: Some(host) }));
        }
        if let Some(id) = &had.dns_record_id {
            cf.delete_record(&s.zone_id, id).await.map_err(bad)?;
        }
        self.set_address(|a| *a = Address { hostname: host, ..Default::default() }).map_err(|e| (409, e))?;
        if had.open {
            setup.route(&cf, &s).await.map_err(bad)?;
        }
        Ok(())
    }

    /// Keeps the address in step with the shares: looked at every few seconds, a Cloudflare call only when something
    /// must change. `listens`: the share port is the board's.
    pub fn keep_address(self: &Arc<Self>, listens: bool) {
        let web = self.cf.get().unwrap_or_default();
        let (open, a) = self.store.with(|f| (f.shares.iter().any(|s| s.open()), f.address.clone().unwrap_or_default()));
        if !web.enabled {
            // Turned off for good (`CfSetup::off` removed the record): the name is made anew next time.
            if web.stage.is_empty() && (a.dns_record_id.is_some() || a.open) {
                let _ = self.set_address(|a| {
                    a.dns_record_id = None;
                    a.open = false;
                });
                *self.address.now.lock() = Now::default();
                self.changed();
            }
            return;
        }
        let now = now_ms();
        let lost = self.port_wanted() && !listens;
        let (reach, retry_at, turned) = {
            let mut n = self.address.now.lock();
            let turned = std::mem::replace(&mut n.lost, lost) != lost;
            if turned {
                // What failed before says nothing about now.
                (n.fails, n.retry_at) = (0, 0.0);
                if lost {
                    // Ends a look from outside, too.
                    n.look += 1;
                    n.reach = Reach::Failed;
                    n.error = self.gate.get().map(|g| g.taken());
                } else {
                    (n.reach, n.error) = (Reach::Unknown, None);
                }
            }
            (n.reach, n.retry_at, turned)
        };
        if turned {
            self.changed();
        }
        if now < retry_at || lost && !a.open {
            return;
        }
        let over = lost || !open && a.open && a.closes_at.as_deref().and_then(parse_date).is_some_and(|t| now >= t);
        if open && !(a.open && a.dns_record_id.is_some()) || over {
            if self.address.working.swap(true, Ordering::SeqCst) {
                return;
            }
            let me = self.clone();
            tokio::spawn(async move {
                let r = if over { me.close_address(lost).await } else { me.open_address().await.map_err(|e| e.message) };
                {
                    let mut n = me.address.now.lock();
                    match &r {
                        Ok(()) => (n.fails, n.retry_at) = (0, 0.0),
                        Err(e) => {
                            n.fails += 1;
                            // A name that leads to another program can't wait long.
                            n.retry_at = now_ms() + if lost { 10_000.0 } else { [30_000.0, 60_000.0, 300_000.0, 1_800_000.0][(n.fails as usize - 1).min(3)] };
                            if !over {
                                n.reach = Reach::Failed;
                                n.error = Some(e.clone());
                            }
                            eprintln!("[share] the address: {e}");
                        }
                    }
                }
                me.address.working.store(false, Ordering::SeqCst);
                me.changed();
            });
        } else if open && reach == Reach::Unknown {
            // The board started again: Cloudflare kept the list, so only look.
            self.look_from_outside(false);
        }
    }

    /// Asks for the address from outside until it answers with the share port's own mark.
    fn look_from_outside(self: &Arc<Self>, fresh: bool) {
        let Some(host) = self.hostname() else { return };
        let look = {
            let mut n = self.address.now.lock();
            if n.reach == Reach::Open && !fresh || (n.reach == Reach::Opening && !fresh) {
                return;
            }
            n.reach = Reach::Opening;
            n.error = None;
            n.look += 1;
            n.look
        };
        let me = self.clone();
        tokio::spawn(async move {
            let began = now_ms();
            let mut good = 0;
            while me.address.now.lock().look == look && me.hostname().as_deref() == Some(&host) {
                good = if me.reached(&host).await { good + 1 } else { 0 };
                let slow = now_ms() - began > SLOW_MS;
                let told = {
                    let mut n = me.address.now.lock();
                    if n.look != look {
                        return;
                    }
                    if good >= GOOD {
                        n.reach = Reach::Open;
                        n.error = None;
                        true
                    } else if n.reach == Reach::Opening && slow {
                        n.reach = Reach::Failed;
                        n.error = Some(format!("The board can't reach https://{host} from outside yet. It keeps trying."));
                        true
                    } else {
                        false
                    }
                };
                if told {
                    me.changed();
                }
                if good >= GOOD {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(if slow { 30_000 } else if good > 0 { 300 } else { 1_000 })).await;
            }
        });
    }

    /// One look. It connects to where the board's own address is (any of Cloudflare's servers answers for both names),
    /// so this Mac never keeps a "no such name" from before the name was there.
    async fn reached(&self, host: &str) -> bool {
        let mut b = reqwest::Client::builder().timeout(Duration::from_secs(6)).redirect(reqwest::redirect::Policy::none()).no_proxy();
        let fake = std::env::var("CKANBAN_SHARE_PROBE").ok().filter(|u| crate::outside::cloudflare::token::loopback_url(u));
        if fake.is_none() {
            let Some(own) = self.web_address().map(|s| s.hostname) else { return false };
            match tokio::net::lookup_host((own.as_str(), 443)).await.ok().and_then(|mut a| a.next()) {
                Some(ip) => b = b.resolve(host, ip),
                None => return false,
            }
        }
        let Ok(client) = b.build() else { return false };
        let url = fake.map_or_else(|| format!("https://{host}/robots.txt"), |u| format!("{}/robots.txt", u.trim_end_matches('/')));
        let r = client.get(url).header("host", host).send().await;
        r.is_ok_and(|r| r.headers().get("x-ckanban-listener").is_some_and(|v| v == "share"))
    }

    /// Waits until people can open the address, at most `most`.
    pub async fn wait_open(&self, most: Duration) {
        let end = tokio::time::Instant::now() + most;
        while self.address.now.lock().reach == Reach::Opening && tokio::time::Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Whether the share port should listen: something is shared, or it was within the last day.
    pub fn port_wanted(&self) -> bool {
        let now = iso(now_ms());
        self.store.with(|f| f.shares.iter().any(|s| s.open()) || f.address.as_ref().is_some_and(|a| a.closes_at.as_deref().is_some_and(|t| t > now.as_str())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        let mut s = CfSettings { hostname: "leo.ckanban.dev".into(), zone_name: "ckanban.dev".into(), ..Default::default() };
        assert_eq!(default_name(&s), "leo-share.ckanban.dev");
        assert!(under("x.ckanban.dev", &s) && !under("leo.ckanban.dev", &s) && !under("ckanban.dev", &s) && !under("evilckanban.dev", &s) && !under("a.other.dev", &s));
        s.hostname = "ckanban.dev".into();
        assert_eq!(default_name(&s), "share.ckanban.dev");
    }
}

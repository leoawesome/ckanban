//! The looks that keep sharing true: what ends a share (Done any way there, deleted, moved, a week without a visit),
//! who is here, the address, the alerts, and the Sends whose Undo is over. All from memory but for what changed; at
//! most `MAX_OPEN` shares are looked at.

use std::sync::Arc;
use std::time::Duration;

use ckanban_core::time::now_ms;

use super::Shares;
use super::store::Share;
use crate::board_mode::BoardMode;

/// Looks in a row a ticket must be gone: its file is replaced on every save, and one look may fall between.
const GONE_LOOKS: u32 = 3;

pub(super) fn start(shares: &Arc<Shares>, board: &Arc<BoardMode>) {
    let ms = std::env::var("CKANBAN_TICK_MS").ok().and_then(|v| v.parse::<u64>().ok()).filter(|n| *n > 0).unwrap_or(500).clamp(10, 500);
    let every = |name: &'static str, ms: u64, f: fn(&Arc<Shares>)| {
        let me = shares.clone();
        let task = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(ms));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                // Nothing shared (most of the time): no thread is asked for.
                if me.store.with(|f| f.shares.is_empty()) && !me.store.unsaved() {
                    continue;
                }
                let me = me.clone();
                if tokio::task::spawn_blocking(move || f(&me)).await.is_err() {
                    eprintln!("[share] {name} tick failed");
                }
            }
        });
        board.core.on_stop(name, move || task.abort());
    };
    every("share-watch", ms, |s| s.watch_tick());
    // Its own timer: handing a message over can start a run and take a while.
    every("share-sends", ms, |s| s.sends_tick());
    every("share-alerts", ms, |s| s.alerts_tick());
    let me = shares.clone();
    let task = tokio::spawn(async move {
        // The board's own web address comes up first after a start.
        loop {
            // The port before the address: a name that leads to a port the board doesn't have is taken back.
            let listens = me.gate.get().is_some_and(|g| g.sync());
            me.keep_address(listens);
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
    board.core.on_stop("share-address", move || task.abort());
    // Who waited before the restart, for the cards.
    let me = shares.clone();
    tokio::task::spawn_blocking(move || {
        for s in me.store.open_shares() {
            if me.look_at_waits(&s.profile, &s.ticket_id) {
                me.card_again(&s.profile, &s.ticket_id);
            }
        }
    });
}

impl Shares {
    fn watch_tick(self: &Arc<Self>) {
        let now = now_ms();
        let Some(b) = self.board() else { return };
        if self.store.save_again(now) {
            self.changed();
        }
        if let Some(lost) = self.store.alert_due(now) {
            self.tell_unsaved(lost);
        }
        for s in self.store.open_shares() {
            match b.core.tickets.get(&s.profile, &s.ticket_id) {
                Some(t) => {
                    self.missing.lock().remove(&s.id);
                    if t.status == "done" {
                        self.end("done", |x| x.id == s.id);
                        continue;
                    }
                }
                None if b.core.index.still_loading() => continue,
                None => {
                    let looks = {
                        let mut all = self.missing.lock();
                        let n = all.entry(s.id.clone()).or_default();
                        *n += 1;
                        *n
                    };
                    if looks >= GONE_LOOKS {
                        self.end("deleted", |x| x.id == s.id);
                    }
                    continue;
                }
            }
            self.look_who_is_here(&s, now);
        }
        for sid in self.store.overdue(now) {
            self.end("quiet", |x| x.id == sid);
        }
        self.sweep_uploads(now);
        if self.store.sweep(now) {
            self.changed();
        }
    }

    /// Tells the others when somebody came or left.
    pub(super) fn look_who_is_here(self: &Arc<Self>, s: &Share, now: f64) {
        let mut here: Vec<String> = s.people_in().filter(|p| self.store.here(&s.id, &p.id, now)).map(|p| p.id.clone()).collect();
        if self.owner_here(s, now) {
            here.push("owner".into());
        }
        // The quiet line shows a day after the last visit, without anything else happening.
        if s.quiet(now) && here.is_empty() {
            here.push("quiet".into());
        }
        let before = self.present.lock().insert(s.id.clone(), here.clone());
        if before.unwrap_or_default() != here {
            self.note_share(&s.id);
        }
    }
}

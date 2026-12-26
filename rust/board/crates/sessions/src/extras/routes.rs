//! The R12 routes in board mode, after Bun's gate (Host, Origin, JSON body type: `rust/src/board_mode.rs`):
//! - `GET /api/profiles/:p/learned[?count=1]` (what changed in the memory), `POST .../learned/seen`, `.../learned/clean`
//!   (a clean-up now), `.../learned/changes/:id/undo|redo`: anyone reads, only the user changes.
//! - `POST /api/profiles/:p/find-links` (`src/api/profiles.ts`): the user only.
//! - `GET /api/profiles/:p/tickets/:id/usage` and `.../activity[?before=<byte>]` (`src/api/ticket-info.ts`).
//! - `GET /api/team-usage` (`src/api/system.ts`).
//! - `GET /api/plan`: the plan's windows now, the dollar → plan % rates and how many tickets work (`plan.rs`).
//! - `GET /api/plan/sessions[?session=&offset=&limit=&fresh=1]`: which tickets and chats used a 5-hour window
//!   (`plan_use.rs`).

use std::sync::Arc;

use futures_util::future::BoxFuture;
use serde_json::{json, Value};

use super::Extras;
use crate::runs::side_call::read_side_spend;

/// Whether these routes answer the request (`parts`: the decoded path after `/api/`).
pub fn claims(method: &str, parts: &[String]) -> bool {
    let p = |i: usize| parts.get(i).map(String::as_str);
    if p(0) == Some("team-usage") || (p(0) == Some("plan") && (parts.len() == 1 || (parts.len() == 2 && p(1) == Some("sessions")))) {
        return method == "GET";
    }
    if p(0) != Some("profiles") || parts.len() < 3 {
        return false;
    }
    match p(2) {
        Some("learned") => true,
        Some("find-links") => parts.len() == 3 && method == "POST",
        Some("tickets") => parts.len() == 5 && matches!(p(4), Some("usage" | "activity")) && method == "GET",
        _ => false,
    }
}

pub struct Call<'a> {
    pub method: &'a str,
    pub parts: &'a [String],
    /// `?count=1`.
    pub count_only: bool,
    /// Whether the caller is the user, or a run or chat that proved it works now (asked only for find-links).
    pub user: &'a (dyn Fn() -> BoxFuture<'static, bool> + Send + Sync),
    /// The query's `before` (`.../activity`), as sent.
    pub before: Option<String>,
    /// The plan usage answer (`usage.get()`), for a ticket's Usage tab.
    pub plan: &'a (dyn Fn() -> BoxFuture<'static, Value> + Send + Sync),
    /// What `/api/plan/sessions` asks; None where it isn't answered (a shared ticket).
    pub sessions: Option<Sessions>,
}

pub struct Sessions {
    pub query: super::plan_use::Query,
    /// `fresh=1`.
    pub fresh: bool,
    /// Whether a quick chat or Chat page chat answers now: (board, chat).
    pub chat_running: Arc<dyn Fn(&str, &str) -> bool + Send + Sync>,
}

/// How long Refresh waits for the background job's next pass; the list shows what it had when that takes longer.
const FRESH_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

pub struct Answer {
    pub status: u16,
    pub value: Value,
}

fn ok(v: Value) -> Answer {
    Answer { status: 200, value: v }
}

fn fail(status: u16, m: impl Into<String>) -> Answer {
    Answer { status, value: json!({ "error": m.into() }) }
}

pub async fn answer(x: &Arc<Extras>, c: &Call<'_>) -> Answer {
    if c.parts[0] == "team-usage" {
        let x = x.clone();
        return match tokio::task::spawn_blocking(move || x.team_usage()).await {
            Ok(v) => ok(v),
            Err(e) => fail(500, e.to_string()),
        };
    }
    if c.parts[0] == "plan" && c.parts.len() == 2 {
        let Some(ask) = &c.sessions else { return fail(404, "not found") };
        // The session going on now is brought up to date in the background while a screen shows it.
        if ask.query.session.is_none() || ask.fresh {
            let mut passes = x.plan.passes.subscribe();
            x.plan.wanted.notify_one();
            if ask.fresh {
                let _ = tokio::time::timeout(FRESH_WAIT, passes.changed()).await;
            }
        }
        let (x, q, chats) = (x.clone(), ask.query.clone(), ask.chat_running.clone());
        return match tokio::task::spawn_blocking(move || x.plan_sessions(&q, ckanban_core::time::now_ms(), &*chats)).await {
            Ok(v) if v["gone"] == true => fail(404, "that 5-hour session isn't kept any more"),
            Ok(v) => ok(v),
            Err(e) => fail(500, e.to_string()),
        };
    }
    if c.parts[0] == "plan" {
        let answer = (c.plan)().await;
        let x = x.clone();
        return match tokio::task::spawn_blocking(move || x.plan_totals(&answer, ckanban_core::time::now_ms())).await {
            Ok(v) => ok(v),
            Err(e) => fail(500, e.to_string()),
        };
    }
    let slug = c.parts[1].as_str();
    let dir = ckanban_core::DataDir::new(x.root());
    if dir.profile(slug).is_none() {
        return fail(404, format!("board {slug} not found"));
    }
    match c.parts[2].as_str() {
        "learned" => learned(x, c, slug).await,
        "find-links" => {
            if !(c.user)().await {
                return fail(
                    403,
                    "Finding links is for the user in the board, and for a run or chat that works now: this caller is neither.",
                );
            }
            match x.linker.find(slug).await {
                Ok(v) => ok(v),
                Err(e) => fail(502, format!("Couldn't find links: {e}")),
            }
        }
        _ if c.parts[4] == "activity" => activity(x, c, slug, &c.parts[3]).await,
        _ => ticket_usage(x, c, slug, &c.parts[3]).await,
    }
}

/// The run log's newest page; `?before=` (the previous answer's `before`) pages back, null once the first entry is in
/// (`readActivityPageAsync`).
async fn activity(x: &Arc<Extras>, c: &Call<'_>, slug: &str, id: &str) -> Answer {
    if x.core.index.ticket(slug, id).is_none() {
        return fail(404, format!("ticket {id} not found"));
    }
    let before = match c.before.as_deref() {
        None => None,
        Some(raw) => match crate::sessions::routes::js_number(raw) {
            Some(n) if n >= 0.0 && n.fract() == 0.0 && n.is_finite() => Some(n as u64),
            _ => return fail(400, "before must be a byte offset from a previous page"),
        },
    };
    let file = ckanban_core::DataDir::new(x.root()).activity_path(slug, id);
    let page = tokio::task::spawn_blocking(move || -> std::io::Result<Value> {
        let Some(log) = crate::runs::run_log::open_log(&file) else { return Ok(json!({ "entries": [], "before": null })) };
        let p = ckanban_core::jsonl::read_page(&log, before, None)?;
        Ok(json!({ "entries": p.entries, "before": p.before }))
    })
    .await;
    match page {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => fail(500, e.to_string()),
        Err(e) => fail(500, e.to_string()),
    }
}

async fn learned(x: &Arc<Extras>, c: &Call<'_>, slug: &str) -> Answer {
    let l = &x.learner;
    let n = c.parts.len();
    if n == 3 && c.method == "GET" {
        let (l2, s2) = (l.clone(), slug.to_string());
        let v = tokio::task::spawn_blocking(move || l2.view(&s2)).await.unwrap_or(Value::Null);
        return ok(if c.count_only { json!({ "newCount": v["newCount"] }) } else { v });
    }
    if c.method != "POST" {
        return fail(404, "not found");
    }
    if n == 4 && matches!(c.parts[3].as_str(), "seen" | "clean") {
        if c.parts[3] == "clean" {
            l.clean_now(slug);
        } else {
            l.mark_seen(slug).await;
        }
        let (l2, s2) = (l.clone(), slug.to_string());
        return ok(tokio::task::spawn_blocking(move || l2.view(&s2)).await.unwrap_or(Value::Null));
    }
    if n != 6 {
        return fail(404, "not found");
    }
    let (what, id, act) = (c.parts[3].as_str(), c.parts[4].as_str(), c.parts[5].as_str());
    let r = match (what, act) {
        ("changes", "undo" | "redo") => l.undo(id, act == "redo").await,
        _ => return fail(404, "not found"),
    };
    match r {
        Ok(mut v) => {
            if let Some(o) = v.as_object_mut() {
                o.remove("edits");
            }
            ok(v)
        }
        Err(e) => fail(e.0, e.1),
    }
}

async fn ticket_usage(x: &Arc<Extras>, c: &Call<'_>, slug: &str, id: &str) -> Answer {
    let Some(t) = x.core.index.ticket(slug, id) else { return fail(404, format!("ticket {id} not found")) };
    let plan = (c.plan)().await;
    let window_error = if plan.get("windows").is_some() { None } else { plan.get("error").map(crate::runs::js::to_string) };
    let (x2, s2, i2, main) = (x.clone(), slug.to_string(), id.to_string(), t.main);
    // All of it reads only the ticket's own files (from where they were last read) and the meter's memory.
    let read = tokio::task::spawn_blocking(move || {
        let dir = ckanban_core::DataDir::new(x2.root());
        let now = ckanban_core::time::now_ms();
        let huddles = x2.huddles.list(&s2);
        let src = x2.plan_sources(&s2, &i2, &huddles);
        let teammates = super::usage::teammate_spend(&huddles, &i2);
        let side = read_side_spend(&dir.side_spend_path(&s2, &i2)).cost_usd;
        let family = if main { x2.family_plan(&s2, &i2, now) } else { Value::Null };
        super::usage::ticket_usage(&src, &x2.plan.history(), now, window_error.as_deref(), &teammates, side, family)
    })
    .await;
    match read {
        Ok(v) => ok(v),
        Err(_) => fail(500, "couldn't read the ticket's run log"),
    }
}

impl Extras {
    /// `Huddles.usage`: every teammate's and template's huddles on every board (blocking).
    pub fn team_usage(&self) -> Value {
        let dir = ckanban_core::DataDir::new(self.root());
        let mut input = Vec::new();
        for p in dir.list_profiles().unwrap_or_default() {
            let Some(slug) = p.slug().map(str::to_string) else { continue };
            for h in self.huddles.list(&slug).iter() {
                let host = h.get("hostTicket").and_then(Value::as_str).unwrap_or("");
                let title = self.core.index.ticket(&slug, host).map(|t| t.title.clone());
                input.push((slug.clone(), h.clone(), title));
            }
        }
        super::usage::huddle_usage(&input)
    }
}

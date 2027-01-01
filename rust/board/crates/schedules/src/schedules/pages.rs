//! Board-local page indexes. Build on the routes' blocking pool only when
//! JsonDir publishes a different snapshot or a time boundary passes.
//! `all` pages over every board's index: one folder stat per unchanged board, and only the page's rows are built.
use super::{Fail, Schedules, cron, fail, files::Obj, st};
use crate::runloop::followup::iso_ms;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{cmp::Reverse, collections::HashMap, ops::Range, sync::Arc};

const SIZE: usize = 20;
const DAY: f64 = 86_400_000.0;
type Rows = Vec<Arc<Obj>>;
pub(super) type Cache = Mutex<HashMap<(String, String), Arc<Index>>>;

#[derive(Default)]
struct Jobs {
    open: Rows,
    done: Rows,
    next: Option<(usize, Arc<Obj>)>,
}

#[derive(Default)]
pub(super) struct Index {
    source: Arc<Rows>,
    expires: f64,
    ordered: Rows,
    positions: HashMap<String, usize>,
    jobs: HashMap<String, Jobs>,
    finished: Rows,
    // Each suffix identifies the remaining confirmed batch after a page of deletes.
    batches: Vec<String>,
    enabled: usize,
    failures: usize,
    checkin: bool,
}

impl Index {
    fn build(source: Arc<Rows>, kind: &str, now: f64) -> Self {
        let mut ix = Self {
            expires: f64::INFINITY,
            ..Self::default()
        };
        let mut paused = vec![];
        for row in source.iter() {
            if kind == "jobs" {
                let state = st(row, "state");
                let open = matches!(state, "running" | "scheduled");
                if !open {
                    let expiry = iso_ms(st(row, "updatedAt")) + 7.0 * DAY;
                    if !expiry.is_finite() || expiry <= now {
                        continue;
                    }
                    ix.expires = ix.expires.min(expiry);
                }
                let ticket = st(row, "sourceTicketId");
                for key in std::iter::once("").chain((!ticket.is_empty()).then_some(ticket)) {
                    let group = ix.jobs.entry(key.into()).or_default();
                    if open {
                        group.open.push(row.clone());
                        if state == "scheduled" {
                            group.next.get_or_insert_with(|| (0, row.clone())).0 += 1;
                        }
                    } else {
                        group.done.push(row.clone());
                    }
                }
                continue;
            }
            if kind == "schedules" {
                if super::look::is_look(row) {
                    continue;
                }
                let enabled = row.get("enabled") == Some(&Value::Bool(true));
                ix.enabled += enabled as usize;
                ix.failures += (!st(row, "lastError").is_empty()) as usize;
                ix.checkin |= row.get("quiet") == Some(&Value::Bool(true))
                    || row.get("tags").and_then(Value::as_array).is_some_and(|a| a.iter().any(|t| t == "check-in"));
                // Same fixed-date rule as scheduleGroups.ts.
                let fields: Vec<_> = st(row, "cron").split_whitespace().collect();
                if !st(row, "lastFiredAt").is_empty() && fields.len() == 5 && fields[2..4].iter().all(|f| !f.contains('*') && *f != "?") {
                    let at = st(row, "nextRunAt");
                    let cutoff = if at.is_empty() { f64::INFINITY } else { iso_ms(at) - 300.0 * DAY };
                    if cutoff > now {
                        ix.expires = ix.expires.min(cutoff);
                        ix.finished.push(row.clone());
                        continue;
                    }
                }
                if !enabled {
                    paused.push(row.clone());
                    continue;
                }
            }
            ix.ordered.push(row.clone());
        }
        for group in ix.jobs.values_mut() {
            group
                .done
                .sort_by_cached_key(|r| Reverse(r.get("firedAt").and_then(Value::as_str).unwrap_or_else(|| st(r, "updatedAt")).to_owned()));
        }
        if kind == "schedules" {
            ix.ordered
                .sort_by_cached_key(|r| r.get("nextRunAt").and_then(Value::as_str).unwrap_or("~").to_owned());
            ix.finished.sort_by_cached_key(|r| Reverse(st(r, "lastFiredAt").to_owned()));
            ix.ordered.extend(paused);
            ix.ordered.extend(ix.finished.iter().cloned());
            let mut tail = String::new();
            for chunk in ix.finished.chunks(SIZE).rev() {
                for item in chunk {
                    tail.push_str(st(item, "id"));
                    tail.push('\n');
                }
                tail = super::sha256::hex(tail.as_bytes());
                ix.batches.push(tail.clone());
            }
            ix.batches.reverse();
        }
        for (i, r) in ix.ordered.iter().enumerate() {
            ix.positions.insert(st(r, "id").into(), i);
        }
        ix.source = source;
        ix
    }
}

fn start(offset: usize, total: usize) -> usize {
    offset.min(total.saturating_sub(1)) / SIZE * SIZE
}

/// One board in an all-boards read: its index, or why it can't be read.
struct Board {
    slug: String,
    name: Value,
    index: Result<Arc<Index>, String>,
}

impl Schedules {
    fn index_of(&self, slug: &str, kind: &str) -> Result<Arc<Index>, Fail> {
        let key = (slug.to_owned(), kind.to_owned());
        let source = self.files.snapshot(slug, kind).map_err(|e| fail(500, format!("can't read this board's {kind}: {e}")))?;
        let now = self.now();
        let cached = self.files.pages.lock().get(&key).cloned();
        Ok(cached.filter(|ix| Arc::ptr_eq(&ix.source, &source) && now < ix.expires).unwrap_or_else(|| {
            let ix = Arc::new(Index::build(source, kind, now));
            self.files.pages.lock().insert(key, ix.clone());
            ix
        }))
    }

    /// The views of these rows of one board, and the full detail of the one at `focus`.
    fn rows(&self, slug: &str, kind: &str, rows: &Rows, range: Range<usize>, focus: Option<usize>) -> (Vec<Obj>, Option<Obj>) {
        let mut detail = None;
        let mut out = vec![];
        let tickets = (kind != "loops" && !range.is_empty()).then(|| self.d.tickets.list(slug));
        for (at, r) in range.clone().zip(&rows[range]) {
            let chosen = focus == Some(at);
            if kind == "loops" {
                let mut view = self.loop_row(slug, r, chosen);
                if chosen {
                    detail = Some(view.clone());
                    view.retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "id" | "name" | "enabled" | "state" | "problems" | "everyMinutes" | "lastCheckedAt" | "lastError"
                        )
                    });
                }
                out.push(view);
            } else if let Some(list) = &tickets {
                let id = st(r, "id");
                if kind == "jobs" {
                    let Value::Object(mut view) = self.job_view(slug, r) else { continue };
                    // The titles of the tickets it names: the page may be showing another board, whose tickets it lacks.
                    let named = [r.get("sourceTicketId"), r.get("changedBy").and_then(|c| c.get("ticketId")), r.get("result").and_then(|c| c.get("ticketId"))];
                    let titles: Obj = named
                        .into_iter()
                        .filter_map(|v| v?.as_str())
                        .filter_map(|id| Some((id.to_owned(), list.get(id)?.title.clone().into())))
                        .collect();
                    view.insert("tickets".into(), titles.into());
                    out.push(view);
                    continue;
                }
                let active = list.routine("schedule".into(), id.into()).iter().any(|&i| {
                    let t = list.at(i);
                    matches!(t.status.as_str(), "ready" | "in_progress") || self.d.runs.is_running(slug, &t.id)
                });
                out.push(super::obj(json!({"id":id,"name":r.get("name"),"active":active,"summary":cron::describe(st(r,"cron")),
                    "cron":r.get("cron"),"enabled":r.get("enabled"),"lastError":r.get("lastError"),
                    "lastFiredAt":r.get("lastFiredAt"),"nextRunAt":r.get("nextRunAt")})));
                if chosen {
                    detail = Some(self.row_with_active(slug, r, active));
                }
            }
        }
        (out, detail)
    }

    pub(super) fn page(&self, slug: &str, kind: &str, arg: impl Fn(&str) -> Option<String>) -> Result<Value, Fail> {
        let ix = self.index_of(slug, kind)?;
        let offset = arg("offset").and_then(|s| s.parse().ok()).unwrap_or(0);
        if kind == "jobs" {
            if let Some(ids) = arg("badges") {
                let mut result = Obj::new();
                for id in ids.split(',').filter(|s| !s.is_empty()).take(50) {
                    if let Some((count, j)) = ix.jobs.get(id).and_then(|g| g.next.as_ref()) {
                        result.insert(id.into(), json!({"count":count,"name":j.get("name"),"at":j.get("at")}));
                    }
                }
                return Ok(Value::Object(result));
            }
            let empty = Jobs::default();
            let group = ix.jobs.get(&arg("ticketId").unwrap_or_default()).unwrap_or(&empty);
            let rows = if arg("finished").is_some() { &group.done } else { &group.open };
            let offset = start(offset, rows.len());
            let (page, _) = self.rows(slug, kind, rows, offset..(offset + SIZE).min(rows.len()), None);
            return Ok(json!({"rows":page,"total":rows.len(),"offset":offset,"finished":group.done.len()}));
        }
        if arg("summary").is_some() {
            return Ok(json!({"total":ix.ordered.len(),"enabled":ix.enabled,"failures":ix.failures,"checkin":ix.checkin}));
        }
        if arg("finished").is_some() {
            let offset = start(offset, ix.finished.len());
            let rows: Vec<_> = ix.finished[offset..]
                .iter()
                .take(SIZE)
                .map(|r| json!({"id":r.get("id"),"name":r.get("name")}))
                .collect();
            return Ok(json!({"rows":rows,"offset":offset,"total":ix.finished.len(),"batch":ix.batches.first(),"next":ix.batches.get(1)}));
        }
        let position = arg("selected").and_then(|id| ix.positions.get(&id)).copied();
        let offset = start(position.unwrap_or(offset), ix.ordered.len());
        let focus = arg("listOnly").is_none().then(|| position.unwrap_or(offset));
        let (rows, detail) = self.rows(slug, kind, &ix.ordered, offset..(offset + SIZE).min(ix.ordered.len()), focus);
        Ok(json!({"total":ix.ordered.len(),"offset":offset,"rows":rows,"detail":detail,"finished":ix.finished.len(),"batch":ix.batches.first()}))
    }

    /// `GET /api/routines`: the same rows over every board, 20 at a time, board after board (Less used boards last,
    /// as in the board picker). Each row and the detail carry their `board`, since two boards can hold the same id.
    /// `boards` counts every board; one that can't be read carries `error` and the others still answer.
    pub(super) fn all(&self, arg: impl Fn(&str) -> Option<String>) -> Result<Value, Fail> {
        let kind = arg("kind").filter(|k| matches!(k.as_str(), "schedules" | "loops" | "jobs")).ok_or_else(|| fail(400, "kind must be schedules, loops or jobs"))?;
        let mut profiles = self.files.dir.list_profiles().map_err(|e| fail(500, format!("can't read the boards: {e}")))?;
        profiles.sort_by_key(|p| p.record.get("lessUsed") == Some(&Value::Bool(true)));
        let boards: Vec<Board> = profiles
            .iter()
            .filter_map(|p| {
                let slug = p.slug()?.to_string();
                Some((p.of_teammate().is_some(), Board { name: p.name(), index: self.index_of(&slug, &kind).map_err(|e| e.1), slug }))
            })
            // A teammate's own board only when it has something to show.
            .filter(|(own, b)| !own || b.index.as_ref().is_ok_and(|ix| !ix.ordered.is_empty() || !ix.finished.is_empty() || !ix.jobs.is_empty()))
            .map(|(_, b)| b)
            .collect();
        let empty = Rows::new();
        let past = arg("finished").is_some();
        let list = |ix: &'_ Index| -> (usize, usize) {
            match kind.as_str() {
                "jobs" => ix.jobs.get("").map_or((0, 0), |g| (g.open.len(), g.done.len())),
                _ => (ix.ordered.len(), ix.finished.len()),
            }
        };
        let views: Vec<Value> = boards
            .iter()
            .map(|b| match &b.index {
                Ok(ix) => {
                    let (total, finished) = list(ix);
                    json!({"slug":b.slug,"name":b.name,"total":total,"finished":finished,"batch":ix.batches.first()})
                }
                Err(e) => json!({"slug":b.slug,"name":b.name,"total":0,"finished":0,"batch":null,"error":e}),
            })
            .collect();
        let sum = |i: usize| boards.iter().filter_map(|b| b.index.as_ref().ok()).map(|ix| [list(ix).0, list(ix).1][i]).sum::<usize>();
        let (all, finished) = (sum(0), sum(1));
        if arg("counts").is_some() {
            return Ok(json!({"boards":views,"total":all}));
        }
        let total = if past { finished } else { all };
        // Each readable board's rows and where they start in the whole list.
        let mut parts: Vec<(&Board, &Index, &Rows, usize)> = vec![];
        let mut at = 0;
        for b in &boards {
            let Ok(ix) = &b.index else { continue };
            let rows = match (kind.as_str(), past) {
                ("jobs", false) => ix.jobs.get("").map_or(&empty, |g| &g.open),
                ("jobs", true) => ix.jobs.get("").map_or(&empty, |g| &g.done),
                (_, true) => &ix.finished,
                _ => &ix.ordered,
            };
            parts.push((b, ix.as_ref(), rows, at));
            at += rows.len();
        }
        let position = (!past).then(|| {
            let (board, id) = (arg("board")?, arg("selected")?);
            let (_, ix, _, from) = parts.iter().find(|p| p.0.slug == board)?;
            Some(from + ix.positions.get(&id)?)
        }).flatten();
        let offset = start(position.or_else(|| arg("offset")?.parse().ok()).unwrap_or(0), total);
        let focus = (kind != "jobs" && arg("listOnly").is_none()).then(|| position.unwrap_or(offset));
        let mut rows: Vec<Value> = vec![];
        let mut detail = None;
        for (b, _, list, from) in parts {
            let range = offset.max(from)..(offset + SIZE).min(from + list.len());
            if range.is_empty() {
                continue;
            }
            let (views, full) = self.rows(&b.slug, &kind, list, range.start - from..range.end - from, focus.and_then(|f| f.checked_sub(from)));
            let own = |mut v: Obj| {
                v.insert("board".into(), b.slug.clone().into());
                Value::Object(v)
            };
            detail = full.map(own).or(detail);
            rows.extend(views.into_iter().map(own));
        }
        Ok(json!({"boards":views,"total":total,"offset":offset,"rows":rows,"detail":detail,"finished":finished}))
    }
}

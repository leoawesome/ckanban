//! Board-local page indexes. Build on the routes' blocking pool only when
//! JsonDir publishes a different snapshot or a time boundary passes.
use super::{Schedules, cron, files::Obj, st};
use crate::runloop::followup::iso_ms;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{cmp::Reverse, collections::HashMap, sync::Arc};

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

impl Schedules {
    pub(super) fn page(&self, slug: &str, kind: &str, arg: impl Fn(&str) -> Option<String>) -> Value {
        let key = (slug.to_owned(), kind.to_owned());
        let source = self.files.snapshot(slug, kind);
        let now = self.now();
        let cached = self.files.pages.lock().get(&key).cloned();
        let ix = cached.filter(|ix| Arc::ptr_eq(&ix.source, &source) && now < ix.expires).unwrap_or_else(|| {
            let ix = Arc::new(Index::build(source, kind, now));
            self.files.pages.lock().insert(key, ix.clone());
            ix
        });
        let offset = arg("offset").and_then(|s| s.parse().ok()).unwrap_or(0);
        if kind == "jobs" {
            if let Some(ids) = arg("badges") {
                let mut result = Obj::new();
                for id in ids.split(',').filter(|s| !s.is_empty()).take(50) {
                    if let Some((count, j)) = ix.jobs.get(id).and_then(|g| g.next.as_ref()) {
                        result.insert(id.into(), json!({"count":count,"name":j.get("name"),"at":j.get("at")}));
                    }
                }
                return Value::Object(result);
            }
            let empty = Jobs::default();
            let group = ix.jobs.get(&arg("ticketId").unwrap_or_default()).unwrap_or(&empty);
            let rows = if arg("finished").is_some() { &group.done } else { &group.open };
            let offset = start(offset, rows.len());
            let page: Vec<_> = rows[offset..].iter().take(SIZE).map(|r| self.job_view(slug, r)).collect();
            return json!({"rows":page,"total":rows.len(),"offset":offset,"finished":group.done.len()});
        }
        if arg("summary").is_some() {
            return json!({"total":ix.ordered.len(),"enabled":ix.enabled,"failures":ix.failures,"checkin":ix.checkin});
        }
        if arg("finished").is_some() {
            let offset = start(offset, ix.finished.len());
            let rows: Vec<_> = ix.finished[offset..]
                .iter()
                .take(SIZE)
                .map(|r| json!({"id":r.get("id"),"name":r.get("name")}))
                .collect();
            return json!({"rows":rows,"offset":offset,"total":ix.finished.len(),"batch":ix.batches.first(),"next":ix.batches.get(1)});
        }
        let selected = arg("selected");
        let position = selected.as_ref().and_then(|id| ix.positions.get(id)).copied();
        let offset = start(position.unwrap_or(offset), ix.ordered.len());
        let focus = position.unwrap_or(offset);
        let mut detail = None;
        let mut rows = vec![];
        let tickets = (kind == "schedules").then(|| self.d.tickets.list(slug));
        let with_detail = arg("listOnly").is_none();
        for (i, r) in ix.ordered[offset..].iter().take(SIZE).enumerate() {
            let chosen = offset + i == focus && with_detail;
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
                rows.push(Value::Object(view));
            } else if let Some(list) = &tickets {
                let id = st(r, "id");
                let active = list.routine("schedule".into(), id.into()).iter().any(|&i| {
                    let t = list.at(i);
                    matches!(t.status.as_str(), "ready" | "in_progress") || self.d.runs.is_running(slug, &t.id)
                });
                rows.push(json!({"id":id,"name":r.get("name"),"active":active,"summary":cron::describe(st(r,"cron")),
                    "cron":r.get("cron"),"enabled":r.get("enabled"),"lastError":r.get("lastError"),
                    "lastFiredAt":r.get("lastFiredAt"),"nextRunAt":r.get("nextRunAt")}));
                if chosen {
                    detail = Some(self.row_with_active(slug, r, active));
                }
            }
        }
        json!({"total":ix.ordered.len(),"offset":offset,"rows":rows,"detail":detail,"finished":ix.finished.len(),"batch":ix.batches.first()})
    }
}

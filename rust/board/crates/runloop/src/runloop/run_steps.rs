//! "What the run did" (`runs::run_steps`): at each run's end, its commands worth a look and the files it read,
//! changed or tried to change, from the run's own events (already in memory, no log read).
//!
//! - The ticket's `run-steps.json` keeps the newest `KEEP` runs that used a tool (a plain answer adds nothing, so the
//!   last run that did something stays on show). The panel reads only that file (`GET .../run-steps`).
//! - The ticket keeps a small summary, `runSteps: {run, at, risky, changed, read, tried, unseen}` (counts of the newest
//!   run; `unseen`: commands worth a look not yet marked seen, added up over runs), so the card never carries the lists.
//! - `POST .../run-steps/seen` (the user's click only: a run can't hide its own steps) sets `unseen` to 0.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, now_iso};
use crate::runs::run_steps::{self, Places};

pub const FILE: &str = "run-steps.json";
/// Runs kept in a ticket's file.
const KEEP: usize = 10;

/// One writer of a ticket's file at a time (parts of one run can end close together on a retry).
static STEPS_FILE: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

impl RunLoop {
    fn steps_file(&self, slug: &str, id: &str) -> PathBuf {
        self.tickets.ticket_dir(slug, id).join(FILE)
    }

    /// The ticket's runs, oldest first. Blocking (one small file).
    fn steps_entries(&self, slug: &str, id: &str) -> Vec<Value> {
        std::fs::read(self.steps_file(slug, id)).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.get("runs").and_then(Value::as_array).cloned()).unwrap_or_default()
    }

    /// Saves what this part of a run did and updates the ticket's summary. `root`: the folder the run worked in.
    pub(super) async fn record_run_steps(self: &Arc<Self>, slug: &str, id: &str, run_no: f64, root: &Path, events: &[Value]) {
        let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
        let tmp = std::env::var_os("TMPDIR").map(PathBuf::from);
        // One small call on the blocking pool: the folder's real path, as the run's own tools name it.
        let real = tokio::fs::canonicalize(root).await.ok();
        let places = Places::new(root, &home, tmp.as_deref()).with_real_root(real);
        let report = run_steps::report(events, &places);
        if report.is_null() {
            return;
        }
        let (me, s, i) = (self.clone(), slug.to_string(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || me.save_run_steps(&s, &i, run_no, report)).await;
    }

    fn save_run_steps(&self, slug: &str, id: &str, run_no: f64, mut report: Value) {
        let Some(t) = self.get(slug, id) else { return };
        let _g = STEPS_FILE.lock();
        let mut runs = self.steps_entries(slug, id);
        let new_risky = report.get("riskyCount").and_then(Value::as_u64).unwrap_or(0);
        let mut added_risky = new_risky;
        // Another part of the same run (a retry, a done check's second go): joined with what it did before.
        if let Some(last) = runs.last().filter(|r| r.get("run").and_then(Value::as_f64) == Some(run_no)) {
            let before = last.get("riskyCount").and_then(Value::as_u64).unwrap_or(0);
            report = run_steps::merge(last, &report);
            added_risky = report.get("riskyCount").and_then(Value::as_u64).unwrap_or(0).saturating_sub(before);
            runs.pop();
        }
        report["run"] = json!(run_no);
        report["at"] = json!(now_iso());
        runs.push(report.clone());
        let skip = runs.len().saturating_sub(KEEP);
        let runs: Vec<Value> = runs.into_iter().skip(skip).collect();
        let f = self.steps_file(slug, id);
        let tmp = f.with_extension(format!("json.tmp-{}", std::process::id()));
        let body = serde_json::to_vec(&json!({ "runs": runs })).unwrap_or_default();
        if let Err(e) = std::fs::write(&tmp, body).and_then(|_| std::fs::rename(&tmp, &f)) {
            let _ = std::fs::remove_file(&tmp);
            eprintln!("[run-steps] {slug}/{id}: couldn't save {}: {e}", f.display());
            return;
        }
        let unseen = t.get("runSteps").and_then(|s| s.get("unseen")).and_then(Value::as_u64).unwrap_or(0) + added_risky;
        let n = |k: &str| report.get(k).cloned().unwrap_or(json!(0));
        let summary = json!({
            "run": run_no, "at": report["at"], "risky": n("riskyCount"), "changed": n("changedCount"),
            "read": n("readCount"), "tried": n("triedCount"), "unseen": unseen,
        });
        let mut p = Map::new();
        p.insert("runSteps".into(), summary);
        self.patch_quiet(slug, id, p);
    }

    /// `GET .../run-steps`: the ticket's runs, newest first. Blocking (one small file).
    pub fn run_steps_list(&self, slug: &str, id: &str) -> Value {
        let mut runs = self.steps_entries(slug, id);
        runs.reverse();
        json!({ "runs": runs })
    }

    /// `POST .../run-steps/seen`: the user looked at the list; the card's chip goes until a run adds more. Blocking.
    pub fn run_steps_seen(&self, slug: &str, id: &str) -> Result<(), RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError { status: 404, message: format!("ticket {id} not found") })?;
        let Some(Value::Object(s)) = t.get("runSteps") else { return Ok(()) };
        if s.get("unseen").and_then(Value::as_u64).unwrap_or(0) == 0 {
            return Ok(());
        }
        let mut s = s.clone();
        s.insert("unseen".into(), json!(0));
        let mut p = Map::new();
        p.insert("runSteps".into(), Value::Object(s));
        self.patch_quiet(slug, id, p);
        Ok(())
    }
}

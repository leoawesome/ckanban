//! The board's version-history code (`ckanban-board-git`, same paths: `crate::git::...`) plus the parts that need the
//! tickets or the core: the git routes, the publisher, the same-files pass and the start jobs.

pub use ckanban_board_git::git::*;

pub mod overlap;
pub mod publish;
pub mod routes;

use std::sync::Arc;

use serde_json::{Value, json};

use crate::bus::BusEvent;
use crate::core::Core;

/// Board mode's start job of R6, in the background like Bun's `startup: detectMissing`: setup detection for boards
/// that never had it (saves `profile.json`, sends `profile.updated`). The worktree sweep is `sweep_after_recover`.
pub fn start_jobs(core: &Arc<Core>) {
    let (root, bus) = (core.root.clone(), core.bus.clone());
    tokio::spawn(async move {
        let data = ckanban_core::home::DataDir::new(root);
        let profiles: Vec<Value> = data.list_profiles().unwrap_or_default().into_iter().map(|p| Value::Object(p.record.0)).collect();
        setup::detect_missing(
            profiles,
            |slug| data.profile(slug).map(|p| Value::Object(p.record.0)),
            |p| {
                let Some(map) = p.as_object().cloned() else { return };
                let slug = map.get("slug").and_then(Value::as_str).unwrap_or("").to_string();
                let profile = ckanban_core::home::Profile { record: ckanban_core::record::JsonRecord(map) };
                match profile.save(&data) {
                    Ok(()) => bus.emit(BusEvent::new(json!({ "type": "profile.updated", "slug": slug, "profile": p }))),
                    Err(e) => eprintln!("profile {slug}: worktree setup detection failed: {e}"),
                }
            },
        )
        .await;
    });
}

/// Bun's `startup: sweepWorktrees`, on the board's own `Git` (its ticket writes clear a swept ticket's `worktree`,
/// and a copy being set up right now is seen): started once the board index is loaded and `recover()` ran, so every
/// ticket is known when its copy is looked at. Report-only when deletes are off (`dryrun.rs`). Then the package
/// trim of kept Done copies (`trim.rs`): once after the sweep, then hourly with a small leftover sweep, stopped with
/// the core.
pub fn sweep_after_recover(core: &Arc<Core>, git: Arc<landing::Git>) {
    let task = tokio::spawn(async move {
        git.sweep_worktrees().await;
        // Run temp folders a stopped daemon left behind (those of runs going again now are kept).
        let _ = tokio::task::spawn_blocking(|| crate::runs::run_temp::sweep(None)).await;
        trim::run_forever(git).await;
    });
    core.on_stop("package-trim", move || task.abort());
}

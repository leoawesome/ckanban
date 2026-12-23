//! R12: board extras, ported from `src/board/learner.ts`, `learn.ts`, `lessons.ts`, `linker.ts`, `recall.ts`,
//! `mockups.ts`, `src/usage/ticket-usage.ts` and the team usage of `src/huddle/huddle-usage.ts`. `Extras` holds the
//! services; `routes.rs` answers `/learned`, `find-links`, a ticket's `usage` and `/api/team-usage` in board mode.

pub mod clean;
pub mod learn;
pub mod learner;
pub mod lessons;
pub mod linker;
pub mod mockups;
pub mod noise;
pub mod plan;
pub mod recall;
pub mod routes;
pub mod usage;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use futures_util::future::BoxFuture;
use parking_lot::Mutex;

use crate::core::Core;
use crate::provider;
use crate::runs::side_call::{SideCallInput, SideCallResult};
use crate::team::jobs::{JobRun, SMALL};

/// A side call (`Provider::side_call`), replaceable in tests.
pub type SideFn = Arc<dyn Fn(SideCallInput) -> BoxFuture<'static, SideCallResult> + Send + Sync>;

/// The real side caller: each background call runs as the teammate that has its job (`SideCallInput::job`, "small" when
/// it names none), on that teammate's AI (`Team::job_run`). Claude keeps the model the call asks for. Nobody
/// to do it: an error without a call. Without teammates to ask (no `team`, a board that isn't moved yet): Claude, or the
/// AI the call's board picks for short answers (`helperProvider`) with the board's model and effort for it, by the same rules.
///
/// These calls read text from outside, so each AI has exactly one way in, and a call that can't go that way is an error:
/// it never goes to another AI or to an AI's ordinary connection (`Provider::side_call` of Codex, Gemini or Grok).
pub fn side_caller(team: Option<Arc<crate::team::Team>>) -> SideFn {
    let claude_bin = std::env::var("CKANBAN_CLAUDE_BIN").ok().filter(|b| !b.is_empty()).unwrap_or_else(|| "claude".into());
    let providers = crate::provider::Providers::new(claude_bin);
    Arc::new(move |mut i: SideCallInput| {
        let (team, providers) = (team.clone(), providers.clone());
        Box::pin(async move {
            let (board, job) = (i.board.clone(), i.job.unwrap_or(SMALL));
            // The AIs' states and a few small files (never a walk), off the runtime.
            let run = tokio::task::spawn_blocking(move || match team.as_ref().map(|t| t.job_run(board.as_deref(), job)) {
                Some(JobRun::Settings) | None => {
                    let profile = board.as_deref().and_then(board_profile);
                    let ai = provider::board_pick(profile.as_ref(), provider::HELPER_AI);
                    let choice = match &team {
                        Some(t) => t.job_model(profile.as_ref(), ai),
                        None => provider::board_model(profile.as_ref(), ai),
                    };
                    (JobRun::Settings, Some((ai, choice)))
                }
                Some(run) => (run, None),
            })
            .await;
            let (ai, by) = match run {
                Err(e) => return SideCallResult::Err { error: e.to_string(), cost_usd: None },
                Ok((JobRun::Off(why), _)) => return SideCallResult::Err { error: why, cost_usd: None },
                Ok((JobRun::On(seat), _)) => {
                    if seat.ai != crate::provider::CLAUDE {
                        i.model = seat.model;
                        i.effort = seat.effort;
                    }
                    (seat.ai, Some(seat.card))
                }
                Ok((JobRun::Settings, pick)) => {
                    let (ai, choice) = pick.unwrap_or((provider::CLAUDE, (None, None)));
                    if let Some(why) = provider::pick_refusal(provider::HELPER_AI, ai) {
                        return SideCallResult::Err { error: why, cost_usd: None };
                    }
                    if ai != provider::CLAUDE {
                        (i.model, i.effort) = choice;
                    }
                    (ai, None)
                }
            };
            match ai {
                provider::CLAUDE => providers.claude().side_call(i).await,
                provider::CODEX => provider::routines::codex_job(&providers, i).await,
                provider::GROK => provider::routines::grok_job(&providers, i).await,
                other => SideCallResult::Err { error: format!("{} can't do this job.", provider::provider_name(other)), cost_usd: None },
            }
            .by(by)
        })
    })
}

/// Whether a small job for board `slug` has to wait: nobody can do it (by the rules of `side_caller`), or its AI is
/// signed out or at its usage limit. Blocking: the AIs' states (kept) and a few small files.
fn small_job_held(team: Option<&crate::team::Team>, slug: &str) -> bool {
    let ai = match team.map(|t| t.job_run(Some(slug), SMALL)) {
        Some(JobRun::Off(_)) => return true,
        Some(JobRun::On(seat)) => seat.ai,
        Some(JobRun::Settings) | None => {
            let ai = provider::board_pick(board_profile(slug).as_ref(), provider::HELPER_AI);
            if provider::pick_refusal(provider::HELPER_AI, ai).is_some() {
                return true;
            }
            ai
        }
    };
    team.is_some_and(|t| t.ais().iter().any(|a| a.id == ai && !a.can_run()))
}

/// A board's `profile.json`, if it reads as an object.
fn board_profile(slug: &str) -> Option<serde_json::Map<String, serde_json::Value>> {
    let file = ckanban_core::DataDir::from_env().profile_dir(slug).join("profile.json");
    match serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()? {
        serde_json::Value::Object(m) => Some(m),
        _ => None,
    }
}

pub struct Extras {
    pub root: PathBuf,
    pub learner: Arc<learner::Learner>,
    pub linker: Arc<linker::Linker>,
    pub run_logs: usage::RunLogIndex,
    /// Plan % (window history, transcript index, the cards' numbers): `plan.rs`.
    pub plan: Arc<plan::PlanMeter>,
    pub huddles: usage::HuddleFiles,
    /// One recall index per board (R7a's run prompts call `recall`).
    recall: Mutex<HashMap<String, Arc<recall::RecallIndex>>>,
    comments: crate::index::links::Comments,
    core: Arc<Core>,
}

static LINKER: OnceLock<Arc<linker::Linker>> = OnceLock::new();

/// The board's parent suggestion for a ticket the user made (R2a's `suggest_parent` hook), in the background.
pub fn suggest_parent(slug: &str, id: &str) {
    let (Some(l), Ok(rt)) = (LINKER.get(), tokio::runtime::Handle::try_current()) else { return };
    let (l, slug, id) = (l.clone(), slug.to_string(), id.to_string());
    rt.spawn(async move { l.suggest(&slug, &id).await });
}

impl Extras {
    /// The extras on the board's core; `start` begins the learner's watching. `team`: whose teammates do the small jobs.
    pub fn new(core: &Arc<Core>, side: SideFn, team: Option<Arc<crate::team::Team>>) -> Arc<Extras> {
        let root = core.root.clone();
        let now: Arc<dyn Fn() -> f64 + Send + Sync> = Arc::new(ckanban_core::time::now_ms);
        let learner = learner::Learner::new(
            &root,
            core.index.clone(),
            core.bus.clone(),
            learner::LearnerOptions {
                side: side.clone(),
                sessions: core.services.sessions.clone(),
                runs: core.services.runs.clone(),
                now: now.clone(),
                new_id: Arc::new(learner::new_id),
                settle_ms: std::env::var("CKANBAN_LEARN_SETTLE_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(120_000),
                tidy_check_ms: 3_600_000,
                user_rules: Some(crate::provider::claude::history::files::config_dir().join(lessons::USER_RULES_FILE)),
                held: {
                    let team = team.clone();
                    Arc::new(move |slug: &str| small_job_held(team.as_deref(), slug))
                },
                cleaner: Arc::new(move |slug: &str| team.as_ref()?.job_handle(Some(slug), SMALL)),
            },
        );
        let linker = Arc::new(linker::Linker { index: core.index.clone(), tickets: core.tickets.clone(), side, now: now.clone() });
        Arc::new(Extras {
            learner,
            linker,
            run_logs: usage::RunLogIndex::new(),
            plan: Arc::new(plan::PlanMeter::new(&root, usage::claude_projects_dir())),
            huddles: usage::HuddleFiles::new(&root),
            recall: Mutex::new(HashMap::new()),
            comments: Default::default(),
            root,
            core: core.clone(),
        })
    }

    /// Starts the learner and plugs the linker into ticket creation; both stop with the core.
    pub fn start(self: &Arc<Self>) {
        let _ = LINKER.set(self.linker.clone());
        self.learner.start();
        let l = self.learner.clone();
        self.core.on_stop("learner", move || l.stop());
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// `Board.recall`: "What we did before" for a ticket's first prompt, the rules the board learned and the project's
    /// lessons a run in another folder can't see yet; "" for none (blocking: reads changed tickets' summaries).
    /// `with_user` false is a run nobody talks to (an unattended tool ticket): its brief already says what to do, so it
    /// gets no "What we did before" and none of the lessons about replies to the user. `ai`: what it runs on (Claude reads its
    /// own memory of the project itself, `team::memory::for_run`).
    pub fn recall(&self, slug: &str, ticket: &serde_json::Map<String, serde_json::Value>, with_user: bool, ai: &str) -> String {
        let picked = if with_user { self.picked(slug, ticket) } else { String::new() };
        let id = ticket.get("id").and_then(serde_json::Value::as_str).unwrap_or("");
        let dir = ckanban_core::DataDir::new(&self.root);
        let now = self.core.index.ticket(slug, id).map(|t| t.json.clone()).unwrap_or_else(|| ticket.clone());
        let folder = |k: &str| now.get(k).and_then(serde_json::Value::as_str).filter(|s| !s.is_empty()).map(PathBuf::from);
        let lessons = match dir.profile(slug).and_then(|p| p.record.str("path").map(PathBuf::from)) {
            Some(project) => lessons::lessons_block(&project, folder("worktree").or_else(|| folder("workdir")).as_deref()),
            None => String::new(),
        };
        [picked, crate::team::memory::for_run(&dir, slug, ai, None, with_user), lessons].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n")
    }

    /// "What we did before": related tickets of the board, found by matching words.
    fn picked(&self, slug: &str, ticket: &serde_json::Map<String, serde_json::Value>) -> String {
        let idx = self.recall.lock().entry(slug.to_string()).or_insert_with(|| Arc::new(recall::RecallIndex::new())).clone();
        let list = self.core.index.list(slug);
        let tickets: Vec<recall::RecallTicket> = list.tickets.iter().map(|t| recall::RecallTicket::of(&t.json)).collect();
        let dir = ckanban_core::DataDir::new(&self.root);
        let summary = |id: &str| self.last_summary(&dir.ticket_dir(slug, id));
        // Bun counts its own comment writes; the file's size and time change with every one of them too.
        let stamp = |id: &str| {
            let f = dir.ticket_dir(slug, id).join("comments.jsonl");
            std::fs::metadata(f).map(|m| format!("{}:{:?}", m.len(), m.modified().ok())).unwrap_or_else(|_| "0".into())
        };
        recall::recall_text(&idx.pick(&recall::RecallQuery::of(ticket), &tickets, &summary, &stamp))
    }

    fn last_summary(&self, ticket_dir: &Path) -> Option<String> {
        newest_result(&self.comments.ai(ticket_dir))
    }
}

/// `Store.lastAiSummary`: the newest Claude comment that isn't a board note, whole (its words are matched too).
fn newest_result(ai: &[(String, String)]) -> Option<String> {
    // Beside the board's own lines (`board_line`): what a row of runs shows, but isn't a result here.
    const NOTES: [&str; 11] = [
        "Run failed", "Could not start", "Run stopped", "Planner stopped", "Started a fresh session", "Started a fresh chat",
        "Took over the session", "This ticket's chat is still open", "This ticket's Claude session is still open",
        "Plan done: ", "Stuck: ",
    ];
    let note = |t: &str| NOTES.iter().any(|n| t.starts_with(n)) || crate::index::run_result::board_line(t);
    ai.iter().rev().find(|(t, _)| !note(t.trim())).map(|(t, _)| t.clone())
}

#[cfg(test)]
mod newest_result_tests {
    use super::newest_result;

    #[test]
    fn an_earlier_ticket_shows_its_result_not_the_boards_lines() {
        let of = |rows: &[&str]| newest_result(&rows.iter().map(|t| (t.to_string(), String::new())).collect::<Vec<_>>());
        // Whole, not cut as a row of runs is: the words after the first 300 characters count for the matching.
        let long = format!("Posted 2 replies. {}", "The price stays. ".repeat(40));
        for line in [
            "Moved it to done by its own run (the run ended done).",
            "PR merged.",
            "PR closed without merge.",
            "Changed tags by the run of t_20261220_abcd (\"Prices\").",
            "Follow-up set for Sat 19 Dec 09:00: look again",
            "Plan done: All three tasks are finished.",
            "Stuck: \"Review\" waits for an answer.",
            "Run failed (exit 1): offline",
            "Could not start: offline",
        ] {
            assert_eq!(of(&[&long, line]).as_deref(), Some(long.as_str()), "{line}");
            assert_eq!(of(&[line, line]), None, "{line}");
        }
        for own in ["Created 3 mockups.", "Changed the price on the site.", "Plan for the week is ready.", "Stuck pages load again."] {
            assert_eq!(of(&["An older result.", own]).as_deref(), Some(own));
        }
        assert_eq!(of(&[]), None);
    }
}

//! What a run is told and started with: `roleOf`, `chatArgs`, `chatEnv`, `runBrowsers`, `featureNote`,
//! `takeStatusNotes`, `freshPrompt`, `freshChatContext`, `seedsFromStatus`, `autoFresh`, `startFreshChat`,
//! `withSetupNote`, `scheduleContext` (`board-main.ts`, `board-features.ts`, `board-recovery.ts`, `board-repo.ts`,
//! `board-tickets.ts`), and `followUpPlace` (`web/src/features/ticket/followUp.ts`).

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{RunError, RunLoop, now_iso, obj, ts, uuid};
use crate::families::rules::{fit_parent, is_feature};
use crate::families::status::{read_status, write_status};
use crate::index::family::{feature_root, feature_rows, main_of};
use crate::index::store::BoardList;
use crate::index::ticket::Tk;
use crate::prompts::types::{self as pt, BoardBrowserChoice, Comment, FollowUpPlace, IdTitle, MainRole, RunRole, ToolRole};
use crate::provider::{Conversation, Features, Identity};

/// `BOARD_NOTE_RE` of `src/core/store.ts`: the board's own notes, not a result. The last one is how older boards wrote
/// the line before it.
pub const BOARD_NOTES: [&str; 9] = [
    "Run failed",
    "Could not start",
    "Run stopped",
    "Planner stopped",
    "Started a fresh session",
    "Started a fresh chat",
    "Took over the session",
    "This ticket's chat is still open", "This ticket's Claude session is still open",
];

/// A ticket made by a schedule that runs as a teammate (`teammate`, `teammatePrompt`): the teammate's prompt as the
/// run's instructions, as `handle` (the saved key is only for routing). None for every other ticket.
pub fn teammate_instructions(t: &Tk, handle: &str, job: &str) -> Option<String> {
    t.get("teammate").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let prompt = t.get("teammatePrompt").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
    Some(teammate_words(handle, job, prompt))
}

/// `name`: its handle, "" when it has none (`desk_words`).
pub fn teammate_words(name: &str, job: &str, prompt: &str) -> String {
    let who = if name.is_empty() { String::new() } else { format!(" as @{name}") };
    format!("{}\n\nYour instructions{who}:\n\n{prompt}", desk_words(name, job))
}

/// Who the run is and how the board's teammates work together: short, every ticket run gets it.
/// `name`: its handle, "" for a deleted teammate or one without a handle, which gets plain words.
/// `job`: the line that says what it does, "" for none.
pub fn desk_words(name: &str, job: &str) -> String {
    let (head, names) = if name.is_empty() {
        ("one of the board's teammates".to_string(), "When you name another teammate, use its @name, not the AI behind it.".to_string())
    } else {
        (format!("@{name}"), format!("When you name yourself or another teammate, use these names (@{name}), not the AI behind them."))
    };
    let job = if job.is_empty() { String::new() } else { format!("\n\nYour job: {job}") };
    format!(
        "# You are {head}\nYou are one of the board's teammates, and this ticket is at your desk: you do its work until the user gives the desk to another teammate, who goes on from this chat. {names} Teammates the user asks into this chat only visit: their answers come with their own name, and the work stays yours. A meeting (huddle) is a room of its own where several teammates talk and end with one result. The board keeps what you should remember from the user's corrections.{job}"
    )
}

pub fn board_note(text: &str) -> bool {
    BOARD_NOTES.iter().any(|n| text.starts_with(n))
}

/// `FRESH_CHAT_TOKENS` of `src/chat/chat-cache.ts`.
pub const FRESH_CHAT_TOKENS: f64 = 150_000.0;

/// A ticket moved from Planning (or Backlog) to work starts the work in a fresh chat when its planning chat is longer
/// than this (the size Claude re-reads, from the session summary). A long planning chat (discussion, mockups) lowers the
/// work's quality and is re-read in full every time the work wakes on a cold cache; a short one is kept, so the work
/// still sees what was said. Not a board setting on purpose.
pub const PLANNING_FRESH_TOKENS: f64 = 50_000.0;

/// Whether the work after Planning starts in a fresh chat: the user's tick on "Apply & start work" wins; otherwise a
/// planning chat over `PLANNING_FRESH_TOKENS` starts fresh, and a short or unknown one is kept.
pub fn planning_fresh(choice: Option<bool>, tokens: Option<f64>) -> bool {
    choice.unwrap_or_else(|| tokens.is_some_and(|n| n > PLANNING_FRESH_TOKENS))
}

/// The size of a chat Claude re-reads, from a session summary's `cache` (what `autoFresh` uses); None: unknown.
pub fn chat_tokens(summary: Option<&Value>) -> Option<f64> {
    let cache = summary?.get("cache").filter(|c| c.is_object())?;
    cache.get("coldTokens").filter(|v| !v.is_null()).or_else(|| cache.get("tokens")).and_then(Value::as_f64)
}

/// "86k" (rounded to the nearest thousand, at least 1k).
pub fn k_tokens(n: f64) -> String {
    format!("{}k", ((n / 1000.0).round() as i64).max(1))
}

/// How the ticket's notice starts when its run had no browser (cleared by a later run that has one).
const NO_BROWSER_NOTICE: &str = "This run has no browser:";

/// A run's board browsers (`RunBrowsers`): tool servers, the prompt note, whether to leave out Claude in Chrome.
#[derive(Default)]
pub struct RunBrowsers {
    pub servers: Map<String, Value>,
    pub note: Option<String>,
    pub no_chrome: bool,
}

/// Which browsers a run gets from its picks (`browser_plan`), before anything is granted.
#[derive(Debug, Default, PartialEq)]
pub struct BrowserPlan {
    /// Board browsers that exist, in the order the run hears them (the default first for "Any board browser").
    pub ids: Vec<String>,
    /// Board browsers picked by id that were removed since: (id, pick note).
    pub missing: Vec<(String, Option<String>)>,
    /// Each picked board browser's note from the pick (the browser's own note is used otherwise).
    pub pick_notes: Vec<(String, String)>,
    /// "Any board browser" (also nothing picked): start in the default, switch when another note fits better.
    pub any: bool,
    /// The user's own Chrome (Claude in Chrome) stays: a Claude run with a Chrome pick while the opt-in is on.
    pub keep_chrome: bool,
}

/// How a run's picks map to browsers (`browser_plan`). `browsers`: every board browser as (id, default), in list order;
/// `own_chrome`: the opt-in; `claude`: the run is Claude's.
/// - nothing picked, or "any": every board browser, the default first;
/// - "board" picks ("Only these"): just those;
/// - "chrome"/"ask" picks ("My own Chrome"): Claude in Chrome for a Claude run while the opt-in is on; otherwise
///   (another AI, or the opt-in off) the default board browser in its place. Board picks listed with them still apply.
/// - "board" and "chrome"/"ask" picks together: a choice saved before board browsers had a default (the Browsers
///   window can't make one now; e.g. a board's two WhatsApp browsers plus two of the user's Chromes). The board
///   browsers it lists stay, and the default board browser joins them in front for every AI, so Claude and another AI
///   get the same board browsers; a Claude run also keeps Claude in Chrome while the opt-in is on.
pub fn browser_plan(picks: Option<&Value>, browsers: &[(String, bool)], own_chrome: bool, claude: bool) -> BrowserPlan {
    let list: Vec<&Value> = picks.and_then(Value::as_array).into_iter().flatten().collect();
    let kind = |p: &Value| p.get("kind").and_then(Value::as_str).unwrap_or("").to_string();
    let chrome = list.iter().any(|p| matches!(kind(p).as_str(), "chrome" | "ask"));
    let keep_chrome = chrome && claude && own_chrome;
    let exists = |id: &str| browsers.iter().any(|(b, _)| b == id);
    let default = browsers.iter().find(|(_, d)| *d).or(browsers.first()).map(|(b, _)| b.clone());
    let mut plan = BrowserPlan { keep_chrome, ..Default::default() };
    let any = list.is_empty() || list.iter().any(|p| kind(p) == "any");
    for p in &list {
        if kind(p) != "board" {
            continue;
        }
        let Some(id) = p.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) else { continue };
        let note = p.get("note").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        if !exists(id) {
            plan.missing.push((id.to_string(), note));
            continue;
        }
        if let Some(n) = note {
            plan.pick_notes.push((id.to_string(), n));
        }
        if !plan.ids.iter().any(|x| x == id) {
            plan.ids.push(id.to_string());
        }
    }
    if any {
        plan.any = true;
        let mut all: Vec<String> = default.iter().cloned().collect();
        all.extend(browsers.iter().map(|(b, _)| b.clone()).filter(|b| Some(b) != default.as_ref()));
        plan.ids = all;
    } else if chrome
        && (!keep_chrome || !plan.ids.is_empty() || !plan.missing.is_empty())
        && let Some(d) = default
        && !plan.ids.contains(&d)
    {
        plan.ids.insert(0, d);
    }
    plan
}

/// The prompt's view of a ticket.
/// How many sites per browser a browser tool server is told about (its hint when another browser has the site).
const SIGNED_IN_ARG_MAX: usize = 100;

/// Gives each board browser tool server of a run `--signed-in <json>`: `{"own": [sites], "others": [{name, server,
/// sites}]}`, the run's other browsers and the sites they are signed in to, so opening a site that only another one
/// is signed in to says so. Site names only. Left off when no other browser is signed in anywhere.
pub fn add_signed_in_args(servers: &mut Map<String, Value>, ids: &[String], signed: &std::collections::HashMap<String, Vec<String>>, name_of: impl Fn(&str) -> Option<String>) {
    let capped = |i: &str| signed.get(i).map(|v| v.iter().take(SIGNED_IN_ARG_MAX).cloned().collect::<Vec<_>>()).unwrap_or_default();
    for id in ids {
        let server = crate::browsers::board_browsers::server_name(id);
        let others: Vec<Value> = ids
            .iter()
            .filter(|o| *o != id && servers.contains_key(&crate::browsers::board_browsers::server_name(o)))
            .filter_map(|o| {
                let sites = capped(o);
                (!sites.is_empty()).then(|| json!({ "name": name_of(o).unwrap_or_else(|| o.clone()), "server": crate::browsers::board_browsers::server_name(o), "sites": sites }))
            })
            .collect();
        if others.is_empty() {
            continue;
        }
        let Some(args) = servers.get_mut(&server).and_then(|v| v.get_mut("args")).and_then(Value::as_array_mut) else { continue };
        args.push(json!("--signed-in"));
        args.push(json!(json!({ "own": capped(id), "others": others }).to_string()));
    }
}

pub fn prompt_ticket(t: &Tk) -> pt::Ticket {
    serde_json::from_value(Value::Object(t.json.clone())).unwrap_or_default()
}

/// Another AI than Claude: its name and whether it has a browser of its own, so the prompt leaves out Claude-only
/// tools (Claude in Chrome, claude.ai artifacts). Claude: nothing changes.
pub fn set_prompt_ai(pt: &mut pt::Ticket, root: &std::path::Path, provider: &dyn crate::provider::Provider) {
    if provider.id() != crate::provider::CLAUDE {
        pt.ai_id = Some(provider.id());
        pt.ai_name = Some(crate::tickets::files::bot_name(root, provider.id()));
        pt.ai_browser = provider.capabilities().browser;
    }
}

pub fn comment(v: &Value) -> Comment {
    serde_json::from_value(v.clone()).unwrap_or_default()
}

/// `folderTurns`: tickets that edit the board's folder in place take turns. Missing: off (they run together).
pub fn folder_turns_on(p: Option<&Map<String, Value>>) -> bool {
    p.and_then(|p| p.get("folderTurns")) == Some(&Value::Bool(true))
}

/// Adds the shared folder rule inside the prompt's last board context (or in a context of its own).
pub fn shared_folder_note(prompt: String) -> String {
    let text = format!("# Shared folder\n{}", crate::prompts::rules::SHARED_FOLDER_RULE);
    match prompt.rfind("\n</ckanban-context>") {
        Some(at) => format!("{}\n\n{text}{}", &prompt[..at], &prompt[at..]),
        None => crate::git::setup::with_board_text(&prompt, &text, "Shared folder"),
    }
}

/// `workspaceOf(p) === "folder"`.
pub fn folder_workspace(p: Option<&Map<String, Value>>) -> bool {
    p.and_then(|p| p.get("workspace")).and_then(Value::as_str) == Some("folder")
}

/// `runOptions(t, p, workflows)`: (effort, ultracode). Effort: the ticket's, else the board's; ultracode: the board's.
pub fn run_options(t: Option<&Tk>, p: Option<&Map<String, Value>>, workflows: bool) -> (Option<String>, bool) {
    let level = |e: Option<&str>| match e {
        Some("ultracode") => Some("xhigh".to_string()),
        Some(e) if !e.is_empty() => Some(e.to_string()),
        _ => None,
    };
    let legacy = |e: Option<&str>| (e == Some("ultracode")).then_some(true);
    let te = t.and_then(|t| t.s("effort"));
    let pe = p.and_then(|p| p.get("effort")).and_then(Value::as_str);
    let effort = level(te).or_else(|| level(pe));
    // Ultracode is the board's alone: a ticket's saved `ultracode` (or its old "ultracode" effort) is ignored.
    let pu = p.and_then(|p| p.get("ultracode")).and_then(Value::as_bool);
    let on = pu.or_else(|| legacy(pe)).unwrap_or(false);
    (effort, workflows && on)
}

/// `followUpPlace`: where follow-up work on a ticket goes.
pub fn follow_up_place(list: &BoardList, id: &str) -> Option<FollowUpPlace> {
    let t = list.get(id)?;
    let mut up: Vec<Arc<Tk>> = Vec::new();
    let mut seen = std::collections::HashSet::from([t.id.clone()]);
    let mut p = t.parent_link().and_then(|(p, _)| list.get(p)).cloned();
    while let Some(x) = p {
        if !seen.insert(x.id.clone()) {
            break;
        }
        p = x.parent_link().and_then(|(q, _)| list.get(q)).cloned();
        up.push(x);
    }
    if let Some(main) = up.iter().find(|p| p.main) {
        return Some(FollowUpPlace::Step { main: IdTitle { id: main.id.clone(), title: main.title.clone() } });
    }
    if up.is_empty() {
        return Some(FollowUpPlace::Main);
    }
    let _ = fit_parent(list, &t.id);
    Some(FollowUpPlace::Ticket {})
}

impl RunLoop {
    /// `roleOf`: the main or tool rules a run of `t` gets.
    pub(super) fn role_of(&self, slug: &str, t: &Tk, repo: &str, in_place: bool) -> Option<RunRole> {
        let list = self.tickets.list(slug);
        if t.main {
            let now = list.get(&t.id).cloned().unwrap_or_else(|| Arc::new(t.clone()));
            let has_tasks = feature_rows(&list, &now.id).len() > 1;
            let planned = if has_tasks {
                Some("it already has tickets in its family".to_string())
            } else if now.is("statusAt") {
                Some("its \"Where we are\" status is already written".to_string())
            } else {
                None
            };
            let above = now.parent_link().map(|(p, _)| p.to_string()).filter(|p| list.get(p).is_some()).and_then(|p| feature_root(&list, &p)).map(|i| list.at(i));
            let profile = self.profile(slug);
            return Some(RunRole::Main(MainRole {
                repo: repo.into(),
                branch: if in_place { None } else { ts(&now, "branch").map(str::to_string) },
                in_place,
                paused: (now.plan_state() == Some("paused")).then_some(true),
                planned,
                sub_feature_of: above.map(|a| IdTitle { id: a.id.clone(), title: a.title.clone() }),
                // Not a sub-feature: switching to one session is refused there (`one_session_refusal`).
                small_job: !has_tasks && now.parent_link().is_none(),
                task_models: profile.as_ref().and_then(|p| p.get("taskModels")).filter(|v| !v.is_null()).cloned(),
            }));
        }
        if !t.tool {
            return None;
        }
        let main = main_of(&list, t).map(|i| list.tickets[i].clone()).or_else(|| feature_root(&list, &t.id).map(|i| list.tickets[i].clone())).unwrap_or_else(|| Arc::new(t.clone()));
        let parent = t.parent_id.as_deref().and_then(|p| list.get(p)).cloned().unwrap_or_else(|| main.clone());
        let saved = read_status(&self.tickets.ticket_dir(slug, &main.id).join("outputs"));
        let status_path = self.families.refresh_status_file(slug, &main.id).map(|p| p.to_string_lossy().into_owned());
        let siblings: Vec<Arc<Tk>> = crate::tickets::writer::children_of(&list, &parent.id).into_iter().cloned().collect();
        let deps = crate::tickets::writer::resolve_deps(t, &siblings).0;
        let dep_reports = deps.iter().map(|d| pt::DepReport { id: d.id.clone(), title: d.title.clone(), path: self.families.report_of(slug, &d.id) }).collect();
        let goal = saved.as_ref().and_then(|s| s.get("goal")).and_then(Value::as_str).map(crate::runs::js::trim).filter(|g| !g.is_empty()).map(str::to_string).unwrap_or_else(|| main.title.clone());
        let out = self.outputs_dir(slug, &t.id);
        let v = json!({
            "kind": "tool", "repo": repo, "parent": { "id": parent.id, "title": parent.title }, "main": { "id": main.id, "title": main.title },
            "goal": goal, "statusPath": status_path, "depReports": [], "mainBranch": if in_place { Value::Null } else { ts(&main, "branch").map(Value::from).unwrap_or(Value::Null) },
            "outputDir": out.to_string_lossy(), "withYou": (t.kind.as_deref() == Some("with_you")).then_some(true),
            "folderCopy": !in_place && repo == "plain" && !t.is("workdir") && t.is(crate::git::folder_copy::FOLDER_CLONE),
            "landOnMain": crate::prompts::deps::land_on_main(&t.body),
        });
        let mut role: ToolRole = serde_json::from_value(v).ok()?;
        role.dep_reports = dep_reports;
        role.notes_path = self.families.notes_of(slug, &main.id);
        Some(RunRole::Tool(role))
    }

    /// `outputsDir`: made if missing.
    pub fn outputs_dir(&self, slug: &str, id: &str) -> PathBuf {
        self.families.outputs_dir(slug, id)
    }

    /// `featureNote`: what a run in a feature is told about the status.
    pub(super) fn feature_note(&self, slug: &str, t: &Tk) -> Option<String> {
        let list = self.tickets.list(slug);
        let top = list.tickets[feature_root(&list, &t.id)?].clone();
        if !is_feature(&list, &top) {
            return None;
        }
        let path = self.families.refresh_status_file(slug, &top.id)?;
        let path = path.to_string_lossy();
        Some(if top.id == t.id {
            crate::prompts::planning::feature_main_note(&path)
        } else {
            crate::prompts::planning::feature_member_note(&top.id, &top.title, &path)
        })
    }

    /// `takeStatusNotes`: the user's status notes the top ticket's Claude hasn't had yet (marked delivered).
    pub(super) fn take_status_notes(&self, slug: &str, id: &str) -> Option<String> {
        let dir = self.tickets.ticket_dir(slug, id).join("outputs");
        let mut saved = read_status(&dir)?;
        let notes = saved.get("notes").and_then(Value::as_array).cloned().unwrap_or_default();
        let fresh: Vec<crate::prompts::planning::StatusNote> = notes.iter().filter(|n| !crate::runs::js::truthy(n.get("delivered"))).filter_map(|n| serde_json::from_value(n.clone()).ok()).collect();
        if fresh.is_empty() {
            return None;
        }
        let t = self.get(slug, id)?;
        let marked: Vec<Value> = notes
            .into_iter()
            .map(|mut n| {
                if let Value::Object(m) = &mut n {
                    m.insert("delivered".into(), Value::Bool(true));
                }
                n
            })
            .collect();
        saved.insert("notes".into(), Value::Array(marked));
        let list = self.tickets.list(slug);
        let pr = saved.get("prNotes").and_then(Value::as_object).cloned().unwrap_or_default();
        let f = self.families.facts(slug, &list, id, &pr);
        if let Err(e) = write_status(&dir, &t.id, &t.title, Some(&saved), &f, true) {
            eprintln!("[board] status notes of {slug}/{id}: {e}");
        }
        Some(crate::prompts::planning::status_notes_block(&fresh))
    }

    /// The ticket's comments (the board's notes and the rest).
    pub(super) fn comments(&self, slug: &str, id: &str) -> Vec<Value> {
        self.tickets.comments(slug, id)
    }

    fn last_and_recent(&self, slug: &str, id: &str) -> (Option<String>, Vec<Comment>) {
        let all = self.comments(slug, id);
        let text = |c: &Value| c.get("text").and_then(Value::as_str).unwrap_or("").to_string();
        let last = all.iter().rposition(|c| c.get("author").and_then(Value::as_str) == Some("ai") && !board_note(&text(c)));
        let recent: Vec<Comment> = all.iter().enumerate().filter(|(i, c)| !board_note(&text(c)) && Some(*i) != last).map(|(_, c)| comment(c)).collect();
        let keep = recent.len().saturating_sub(10);
        (last.map(|i| text(&all[i])), recent[keep..].to_vec())
    }

    /// `freshPrompt`: the first prompt of a fresh session.
    /// `ai`: the run's prompt ticket, for its AI's name and browser (`set_prompt_ai`).
    pub(super) fn fresh_prompt(&self, slug: &str, t: &Tk, ai: &pt::Ticket, repo: &str, in_place: bool, output_dir: &str, recall: &str) -> String {
        let (last, recent) = self.last_and_recent(slug, &t.id);
        let profile = self.profile(slug);
        let p = profile.as_ref();
        let ps = |k: &str| p.and_then(|p| p.get(k)).and_then(Value::as_str).unwrap_or("").to_string();
        let mut texts: Vec<Option<&str>> = vec![Some(&t.body), last.as_deref()];
        texts.extend(recent.iter().map(|c| Some(c.text.as_str())));
        let artifacts = crate::provider::artifacts_on(p) || crate::prompts::rules::mentions_artifact(&texts);
        let base = ps("baseBranch");
        let ctx = pt::FreshContext {
            repo: repo.into(),
            in_place: Some(in_place),
            home: p.map(|_| pt::Home { folder: ps("path"), base_branch: base.clone() }),
            linked: t.is("workdir"),
            base_branch: if base.is_empty() { "main".into() } else { base },
            last_result: last,
            comments: recent,
            output_dir: output_dir.into(),
            auto_huddles: Some(false),
            artifacts: Some(artifacts),
            recall: Some(recall.into()),
        };
        let mut pticket = prompt_ticket(t);
        pticket.look_allowed = ai.look_allowed;
        pticket.ai_name = ai.ai_name.clone();
        pticket.ai_browser = ai.ai_browser;
        let prompt = crate::prompts::chat::fresh_session_prompt(&pticket, &ctx);
        // A session the AI lost: its old chat as text, from the board's log.
        match t.is("carryChat").then(|| self.carried_chat(slug, t)).flatten() {
            Some(c) => format!("{prompt}\n\n{}", crate::prompts::chat::lost_chat_block(&c.text)),
            None => prompt,
        }
    }

    /// The old chat of the lost session (and of the ones lost before it), as text from the board's run log; None when
    /// the ticket isn't continuing a lost session or the log has no messages for it. Blocking (reads the log).
    pub(super) fn carried_chat(&self, slug: &str, t: &Tk) -> Option<crate::sessions::carry::Carried> {
        use crate::sessions::carry;
        let earlier: Vec<Value> = t.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        let last = earlier.last().filter(|e| e.get("lost").and_then(Value::as_bool) == Some(true))?;
        let lost = last.get("sessionId").and_then(Value::as_str)?;
        let log = self.tickets.ticket_dir(slug, &t.id).join("activity.jsonl");
        let entries = carry::log_entries(&log, &carry::chain(&earlier, lost));
        carry::carry_text(&entries, carry::CARRY_TOKENS, Some("search_chat on this ticket (then read_chat on a result's ref) fetches them"))
    }

    /// The ticket's session can't be resumed (the AI's file is gone, or the resume said so): the next run starts a new
    /// session that carries the old chat as text (`carryChat`). The old session goes to `earlierSessions` marked `lost`
    /// (the chat keeps showing it from the board's log), and the chat says so. `ai`: the AI's name for the note.
    pub(super) fn continue_lost(&self, slug: &str, t: &Tk, ai: &str) -> Result<Arc<Tk>, RunError> {
        let mut list = t.get("earlierSessions").and_then(Value::as_array).cloned().unwrap_or_default();
        if let Some(s) = ts(t, "sessionId") {
            list.push(json!({ "sessionId": s, "endedAt": now_iso(), "lost": true }));
        }
        let p = obj(json!({
            "sessionId": uuid(),
            "sessionStarted": false,
            "freshSession": true,
            "carryChat": true,
            "freshAuto": null,
            "freshFromPlanning": null,
            "chatRules": null,
            "descriptionSent": null,
            "error": null,
            "earlierSessions": list,
        }));
        let t = self.patch(slug, &t.id, p)?;
        let text = if self.carried_chat(slug, &t).is_some() {
            format!("The earlier session was gone, so {ai} continued in a new one with this chat as context.")
        } else {
            format!("The earlier session was gone, so {ai} continued in a new one; it gets the ticket, its last result and recent comments instead.")
        };
        self.note(slug, &t.id, &text);
        Ok(t)
    }

    /// `freshChatContext`.
    pub(super) fn fresh_chat_context(&self, slug: &str, t: &Tk) -> String {
        let (last, recent) = self.last_and_recent(slug, &t.id);
        if let Some(c) = t.is("carryChat").then(|| self.carried_chat(slug, t)).flatten() {
            let f = self.seeds_from_status(slug, t).then(|| self.fresh_feature(slug, t));
            return crate::prompts::chat::lost_chat_note(&prompt_ticket(t), last.as_deref(), &recent, f.as_ref(), &c.text);
        }
        if !self.seeds_from_status(slug, t) {
            return crate::prompts::chat::fresh_chat_note(&prompt_ticket(t), last.as_deref(), &recent, None);
        }
        let f = self.fresh_feature(slug, t);
        crate::prompts::chat::fresh_chat_note(&prompt_ticket(t), last.as_deref(), &recent, Some(&f))
    }

    /// A main ticket's or feature's status and tool tickets, for a chat that starts fresh.
    fn fresh_feature(&self, slug: &str, t: &Tk) -> pt::FreshFeature {
        let status = self.families.refresh_status_file(slug, &t.id).filter(|p| p.exists()).and_then(|p| std::fs::read_to_string(p).ok());
        let list = self.tickets.list(slug);
        let kids: Vec<Arc<Tk>> = list.tickets.iter().filter(|c| c.parent_id.as_deref() == Some(&t.id) || c.part_of.as_deref() == Some(&t.id)).cloned().collect();
        let table = crate::families::plan::wake_table(&kids, &list, &|id| self.is_running(slug, id));
        pt::FreshFeature { status, table, auto: t.is("freshAuto") }
    }

    /// The first work prompt after a fresh start from Planning: where the planning chat is, and (main ticket or
    /// feature, outside a chat that already got its status) where the feature stands.
    pub(super) fn planning_fresh_context(&self, slug: &str, t: &Tk, with_status: bool) -> String {
        let f = (with_status && self.seeds_from_status(slug, t)).then(|| self.fresh_feature(slug, t));
        crate::prompts::chat::planning_fresh_note(f.as_ref())
    }

    /// `seedsFromStatus`: a main ticket or a feature's top: its fresh chats start from the status.
    pub fn seeds_from_status(&self, slug: &str, t: &Tk) -> bool {
        t.main || is_feature(&self.tickets.list(slug), t)
    }

    /// `autoFresh`: a cold, large main or feature chat starts its next turn fresh. The ticket as it is now. So does any
    /// other ticket's (not a task's) when its follow-up (`follow_up`) woke it for the restart it waited for: one check
    /// doesn't need the whole chat read again.
    pub(super) fn auto_fresh(&self, slug: &str, t: Arc<Tk>, follow_up: bool) -> Arc<Tk> {
        let late_check = || follow_up && !t.tool && Self::log_of(&t).last().is_some_and(|e| e["kind"] == "woke" && e["waited"] == "restart");
        if t.is("freshSession") || !t.is("sessionId") || !(self.seeds_from_status(slug, &t) || late_check()) {
            return t;
        }
        // Right after a start the watcher hasn't looked at the chat yet; `wake_follow_up` has read it for this.
        let summary = |s: &str| if follow_up { self.sessions.summary_now(s) } else { self.sessions.summary(s) };
        let Some(cache) = ts(&t, "sessionId").and_then(summary).and_then(|s| s.get("cache").cloned()).filter(|c| c.is_object()) else { return t };
        let at = cache.get("at").and_then(Value::as_str).and_then(ckanban_core::time::parse_date);
        let ttl = match cache.get("ttl").and_then(Value::as_str) {
            Some("5m") => 300_000.0,
            _ => 3_600_000.0,
        };
        let cold = at.is_some_and(|at| self.now() - at > ttl);
        if !cold {
            return t;
        }
        let limit = self.profile(slug).and_then(|p| p.get("freshChatTokens").and_then(Value::as_f64)).filter(|n| *n != 0.0).unwrap_or(FRESH_CHAT_TOKENS);
        let tokens = cache.get("coldTokens").filter(|v| !v.is_null()).or_else(|| cache.get("tokens")).and_then(Value::as_f64).unwrap_or(0.0);
        if tokens <= limit {
            return t;
        }
        self.start_fresh_chat(slug, &t.id, true).unwrap_or(t)
    }

    /// `startFreshChat`: the next message starts a new session seeded with the ticket (the old one stays shown).
    pub fn start_fresh_chat(&self, slug: &str, id: &str, auto: bool) -> Result<Arc<Tk>, RunError> {
        let t = self.get(slug, id).ok_or_else(|| RunError::other(format!("ticket {id} not found")))?;
        let text = if auto && self.seeds_from_status(slug, &t) {
            crate::runloop::rules::AUTO_FRESH_NOTE
        } else if auto {
            crate::runloop::rules::LATE_CHECK_NOTE
        } else if self.seeds_from_status(slug, &t) {
            "Started a fresh chat: your teammate starts from the status and can look up earlier messages."
        } else {
            "Started a fresh chat: your teammate no longer sees the earlier messages; it gets the ticket, its last result and recent comments instead."
        };
        let extra = obj(json!({ "freshAuto": if auto { Value::Bool(true) } else { Value::Null }, "freshFromPlanning": null }));
        self.begin_fresh_chat(slug, &t, text, extra)
    }

    /// A ticket moved from Planning (or Backlog) to work: its work starts in a fresh chat when `planning_fresh` says so
    /// (`choice`: the tick sent with "Apply & start work"). Called by every move before the status is written, so the
    /// first work run already uses the new session. Only the session summary is read (no transcript parse).
    pub fn fresh_for_work(&self, slug: &str, id: &str, choice: Option<bool>) -> Option<Arc<Tk>> {
        let t = self.get(slug, id)?;
        // No planning chat to leave (never started), or the next run already starts fresh.
        if t.is("freshSession") || !t.is("sessionStarted") {
            return None;
        }
        let sid = ts(&t, "sessionId")?;
        let tokens = chat_tokens(self.sessions.summary(sid).as_ref());
        if !planning_fresh(choice, tokens) {
            return None;
        }
        let text = match tokens.filter(|n| *n > PLANNING_FRESH_TOKENS && choice.is_none()) {
            Some(n) => format!(
                "Started a fresh chat for the work: the planning chat was long ({}), so your teammate starts from the ticket and can look back at the planning chat when it needs to.",
                k_tokens(n)
            ),
            None => "Started a fresh chat for the work, as chosen: your teammate starts from the ticket and can look back at the planning chat when it needs to.".into(),
        };
        let extra = obj(json!({ "freshAuto": null, "freshFromPlanning": true }));
        match self.begin_fresh_chat(slug, &t, &text, extra) {
            Ok(t) => Some(t),
            Err(e) => {
                eprintln!("[board] fresh chat for the work of {slug}/{id}: {e:?}");
                None
            }
        }
    }

    /// The old session goes to `earlierSessions` (when Claude had it), the note is written, and a new session id waits.
    fn begin_fresh_chat(&self, slug: &str, t: &Tk, text: &str, extra: Map<String, Value>) -> Result<Arc<Tk>, RunError> {
        let sid = ts(t, "sessionId").map(str::to_string);
        let mut earlier = t.get("earlierSessions").filter(|v| !v.is_null()).cloned();
        if let Some(s) = &sid
            && (t.is("sessionStarted") || self.session_exists(s))
        {
            let mut list = earlier.and_then(|e| e.as_array().cloned()).unwrap_or_default();
            list.push(json!({ "sessionId": s, "endedAt": now_iso() }));
            earlier = Some(Value::Array(list));
        }
        self.note(slug, &t.id, text);
        let mut p = obj(json!({ "sessionId": uuid(), "sessionStarted": false, "freshSession": true, "carryChat": null }));
        p.extend(extra);
        if let Some(e) = earlier {
            p.insert("earlierSessions".into(), e);
        }
        self.patch(slug, &t.id, p)
    }

    /// `sessionExists`: Claude has a stored session with this id.
    pub fn session_exists(&self, id: &str) -> bool {
        self.provider.history().transcript(id).is_some()
    }

    /// `withSetupNote`: a work run in a copy whose setup command hasn't run learns how to run it.
    pub(super) fn with_setup_note(&self, slug: &str, t: &Tk, profile: &Map<String, Value>, dir: &std::path::Path, refine: bool, prompt: String) -> String {
        let setup = profile.get("setupCommand").and_then(Value::as_str).map(crate::runs::js::trim).unwrap_or("");
        let wt = ts(t, "worktree");
        if refine || !t.is("setupPending") || wt.is_none() || wt.map(std::path::Path::new) != Some(dir) || setup.is_empty() {
            return prompt;
        }
        crate::git::setup::with_board_text(&prompt, &crate::prompts::chat::setup_note(slug, &t.id), "Setup")
    }

    /// A run that may edit the board's folder in place, on a board where tickets share it (no "One ticket at a time
    /// in my folder"), learns that others may change the same files meanwhile.
    pub(super) fn with_shared_folder_note(&self, t: &Tk, profile: &Map<String, Value>, in_place: bool, refine: bool, role: Option<&RunRole>, prompt: String) -> String {
        let edits = !matches!(role, Some(RunRole::Main(_))) && crate::prompts::rules::run_changes_files(t.main, t.tool, refine);
        if !in_place || !edits || folder_turns_on(Some(profile)) {
            return prompt;
        }
        shared_folder_note(prompt)
    }

    /// `scheduleContext`: which schedule a schedule's ticket comes from (R10's scheduler: for a quiet one, also what
    /// it raised that is still open).
    pub(super) fn schedule_context(&self, slug: &str, t: &Tk) -> Option<pt::ScheduleRef> {
        let sid = ts(t, "scheduleId")?.to_string();
        if let Some(h) = self.schedules.get() {
            return h.context(slug, t);
        }
        let file = ckanban_core::DataDir::new(self.root.clone()).profile_dir(slug).join("schedules").join(format!("{sid}.json"));
        let s = std::fs::read_to_string(file).ok().and_then(|t| crate::runs::js::parse(&t));
        Some(pt::ScheduleRef { id: sid, name: s.as_ref().and_then(|s| s.get("name")).and_then(Value::as_str).map(str::to_string), board: slug.into(), quiet: None })
    }

    /// The board's own tool servers (`board-tools.json`'s `mcpServers`), not ours.
    pub fn board_tools(&self, slug: &str) -> Map<String, Value> {
        let file = ckanban_core::DataDir::new(self.root.clone()).profile_dir(slug).join("board-tools.json");
        let mut out = Map::new();
        if let Some(Value::Object(m)) = std::fs::read_to_string(file).ok().and_then(|t| crate::runs::js::parse(&t)).and_then(|v| v.get("mcpServers").cloned()) {
            for (k, v) in m {
                if v.is_object() {
                    out.insert(k, v);
                }
            }
        }
        out
    }

    /// The tool servers a run gets: these, then the board's own (this program's `mcp`).
    pub fn tool_set(&self, servers: Map<String, Value>) -> crate::provider::BoardTools {
        crate::provider::BoardTools { servers, ckanban: self.opts.mcp_argv.clone() }
    }

    /// `browserServers`: tool servers for these board browsers (without starting them). `claim`: the run's secret from
    /// `grant`, so its tools can hold the browser on their first call (None: they can't, e.g. /context). A
    /// one-at-a-time browser's server gets `--single`: it lets the holder use any tab and checks its turn on every call.
    /// `pages`: where the run's end saves the addresses of the tabs it opened (`last_pages`); empty: not saved.
    pub(super) fn browser_servers(&self, ids: &[String], out_dir: Option<&std::path::Path>, claim: Option<&str>, pages: &[PathBuf]) -> Map<String, Value> {
        let mut out = Map::new();
        let Some(b) = &self.browsers else { return out };
        for id in ids {
            let Some(bb) = b.board_browsers.get(id) else { continue };
            let Ok(folder) = b.board_browsers.folder(id) else { continue };
            let dir = out_dir.map(PathBuf::from).unwrap_or_else(|| self.root.join(crate::browsers::board_browsers::BROWSER_FILES_DIR).join(id));
            let (command, args) = self.opts.mcp_argv.split_first().map(|(c, _)| (c.clone(), Vec::<String>::new())).unwrap_or_else(|| ("ckanban".into(), vec![]));
            let mut a = args;
            a.extend(["browser-mcp", "--id", id, "--name", &bb.name, "--dir", &folder.to_string_lossy(), "--out", &dir.to_string_lossy()].map(String::from));
            if bb.sharing == crate::browsers::board_browsers::Sharing::Single {
                a.push("--single".into());
            }
            if let Some(token) = claim {
                a.extend(["--claim".to_string(), token.to_string()]);
            }
            for p in pages {
                a.extend(["--pages".to_string(), p.to_string_lossy().into_owned()]);
            }
            out.insert(crate::browsers::board_browsers::server_name(id), json!({ "command": command, "args": a }));
        }
        out
    }

    /// The browser plan of a ticket's runs (`browser_plan` on its picks and the board browsers as they are now).
    /// Blocking: reads the ticket, the tickets above it and the board (a few small files).
    pub fn run_browser_plan(&self, slug: &str, id: &str, claude: bool) -> Option<BrowserPlan> {
        self.limited_browser_plan(slug, Some(id), claude).map(|(plan, _, _)| plan)
    }

    /// The browser plan held to the board's list (`Browsers::run_picks`): the plan, the picks it came from, and the
    /// refusal when every pick fell outside the list (then the plan is empty). A board browser the plan would add
    /// in front (the default, for a pick of the user's own Chrome) stays out unless the board's list has it too.
    /// Blocking: reads the ticket, the tickets above it and the board (a few small files).
    pub fn limited_browser_plan(&self, slug: &str, id: Option<&str>, claude: bool) -> Option<(BrowserPlan, Vec<crate::browsers::chromes::BrowserPick>, Option<String>)> {
        let b = self.browsers.as_ref()?;
        // A run at work keeps the browsers it started with, whatever is saved meanwhile.
        let own = id.and_then(|i| self.run_of(slug, i)).and_then(|r| r.st.lock().settings.clone());
        let rp = b.run_picks_with(slug, id, own.as_ref());
        if rp.picks.is_empty() {
            return Some((BrowserPlan::default(), Vec::new(), rp.refused));
        }
        let picks = crate::browsers::chromes::picks_json(&Some(rp.picks.clone()));
        let mut plan = browser_plan(Some(&picks), &b.board_browsers.list_defaults(), b.board_browsers.own_chrome(), claude);
        let allowed = b.allowed(slug);
        plan.ids.retain(|i| allowed.has_board(i));
        plan.any = false;
        Some((plan, rp.picks, rp.refused))
    }

    /// The one-at-a-time board browsers a run of the ticket may use (their ids are their device names).
    pub fn single_browsers(&self, slug: &str, id: &str, claude: bool) -> Vec<String> {
        let (Some(b), Some(plan)) = (&self.browsers, self.run_browser_plan(slug, id, claude)) else { return Vec::new() };
        plan.ids.into_iter().filter(|i| b.board_browsers.get(i).is_some_and(|x| x.sharing == crate::browsers::board_browsers::Sharing::Single)).collect()
    }

    /// `chatArgs` + `chatEnv`: what a run of the ticket's chat is, for the provider (no folder, prompt or callbacks
    /// yet): its conversation, model and effort, limits, tool servers, identity (`<board>/<ticket>`, `output_dir`)
    /// and the board's saved keys.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn run_setup(&self, slug: &str, t: &Tk, profile: &Map<String, Value>, refine: bool, session_id: &str, resume: bool, system_prompt: Option<String>, browsers: Option<&RunBrowsers>, output_dir: &str) -> crate::provider::RunSetup {
        let ai = self.tickets.provider_of(slug, t, Some(profile));
        let (mut effort, mut ultracode) = run_options(Some(t), Some(profile), !refine);
        let mut servers = self.board_tools(slug);
        match browsers {
            Some(b) => servers.extend(b.servers.clone()),
            None => {
                let out = self.tickets.ticket_dir(slug, &t.id).join("outputs");
                let ids = self.run_browser_plan(slug, &t.id, ai == crate::provider::CLAUDE).map(|p| p.ids).unwrap_or_default();
                servers.extend(self.browser_servers(&ids, Some(&out), None, &[]));
            }
        }
        // The teammate at the desk says what the ticket doesn't: model and effort.
        let row = self.tickets.desk_row(slug, t, Some(profile), &ai);
        let theirs = |k: &str| row.as_ref().and_then(|r| r.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
        // Another teammate than an AI's own brings its own model.
        let named = theirs("model").filter(|_| row.as_ref().is_some_and(|r| crate::team::presets::ai_of(r).is_none()));
        if ts(t, "effort").is_none() {
            effort = theirs("effort").or(effort);
        }
        let mut model = ts(t, "model").map(str::to_string).or(named).or_else(|| theirs("model")).or_else(|| profile.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string));
        // Another AI than Claude: the ticket's own names, else the board's setting for that AI (Codex: `codexModel`,
        // `codexEffort`); Claude's board model and ultracode don't apply to it.
        if ai != crate::provider::CLAUDE {
            let (mk, ek) = crate::tickets::norm::provider_setting_keys(&ai);
            let text = |k: &str| profile.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
            model = ts(t, "model").map(str::to_string).or_else(|| theirs("model")).or_else(|| text(mk));
            effort = ts(t, "effort").map(str::to_string).or_else(|| theirs("effort")).or_else(|| text(ek));
            ultracode = false;
        }
        let conversation = if resume { Conversation::Resume(session_id.into()) } else { Conversation::New(session_id.into()) };
        let planning_main = if t.tool && matches!(t.s("kind"), Some("explore" | "design" | "review")) {
            self.tickets.main_of(slug, t).filter(|m| matches!(m.status.as_str(), "planning" | "backlog" | "ready"))
        } else {
            None
        };
        let system_prompt = if let Some(main) = &planning_main {
            let mut prompt = system_prompt.unwrap_or_default();
            prompt.push_str("\nThis is a planning task: save your findings in your report. The plan isn't settled yet, so prefer to leave the project's files as they are.");
            if t.s("kind") == Some("design") {
                // The main ticket can only start from an approved mockup in its own outputs.
                let dir = self.tickets.ticket_dir(slug, &main.id).join("outputs/mockups");
                prompt.push_str(&format!(" Save any new HTML mockups directly in {} with unique filenames. Link them in your report.", dir.display()));
            }
            Some(prompt)
        } else {
            system_prompt
        };
        crate::provider::RunSetup {
            conversation: Some(conversation),
            instructions: system_prompt,
            model,
            effort,
            tools: Some(self.tool_set(servers)),
            identity: Identity { ticket: Some(format!("{slug}/{}", t.id)), output_dir: Some(output_dir.into()), ..Default::default() },
            env: (self.opts.key_env)(slug),
            board: profile.clone(),
            features: Features { chrome: !browsers.is_some_and(|b| b.no_chrome), ultracode, ..Default::default() },
            ..Default::default()
        }
    }

    /// `runBrowsers`: each board browser's tool server the run may use (`browser_plan`), and what the run is told.
    /// Nothing starts and nothing is held here: the run may claim them (`grant`, under `lease`), and its tools hold a
    /// browser only from their first browser call (`claim`) until the run ends or makes no browser call for a while; a
    /// one-at-a-time browser also needs the run's turn in the device queue (`take_devices`). A removed browser (or no
    /// Chrome on the Mac) is left out and the run told so. Claude in Chrome stays only for a Claude run that picked the
    /// user's own Chrome while the opt-in is on; another AI never gets it.
    /// `claude`: the run is Claude's; another AI hears the pick in its own words.
    pub async fn run_browsers(&self, slug: &str, id: &str, lease: &str, out_dir: &std::path::Path, claude: bool) -> RunBrowsers {
        self.provider_browsers(slug, id, lease, out_dir, if claude { "claude" } else { "other" }).await
    }

    pub(crate) async fn provider_browsers(&self, slug: &str, id: &str, lease: &str, out_dir: &std::path::Path, ai: &str) -> RunBrowsers {
        self.browsers_picked_by(slug, id, lease, out_dir, ai, None).await
    }

    /// `picks_of`: the ticket whose browser picks a chat gets (a side question about it) instead of the board's.
    pub(crate) async fn browsers_picked_by(&self, slug: &str, id: &str, lease: &str, out_dir: &std::path::Path, ai: &str, picks_of: Option<&str>) -> RunBrowsers {
        let claude = ai == crate::provider::CLAUDE;
        // A trip from the Chat page is a chat that may wait: for its turn, and for the user to sign in.
        let trip = lease.starts_with("trip:");
        let chat = trip || lease.starts_with("chat:");
        let ticket = !chat && !lease.starts_with("huddle:");
        let Some(b) = self.browsers.clone() else { return RunBrowsers::default() };
        b.board_browsers.wait_ready(super::once::BROWSERS_READY_WAIT).await;
        // The picks held to the board's list: a browser outside it never reaches the run (no tool server, no grant,
        // no Chrome device). Every pick outside it: the run has no browser, and it and the card say why.
        // A few small files (the ticket, the tickets above it, the board), read here as the picks were before.
        let (plan, picks, refused) = if chat {
            let (runs, sl, of) = (self.arc(), slug.to_string(), picks_of.map(str::to_string));
            tokio::task::spawn_blocking(move || runs.limited_browser_plan(&sl, of.as_deref(), claude)).await.ok().flatten()
        } else {
            self.limited_browser_plan(slug, Some(id), claude)
        }.unwrap_or_default();
        if let Some(why) = &refused {
            if ticket {
                let mut p = Map::new();
                p.insert("notice".into(), json!(format!("{NO_BROWSER_NOTICE} {why}")));
                let _ = self.tickets.patch(slug, id, p);
            }
            return RunBrowsers { servers: Map::new(), note: Some(crate::prompts::rules::no_browser_on_list_note(why)), no_chrome: true };
        }
        // Nothing on the list this run can use (e.g. another AI on a board that lists only the user's own Chromes, or a
        // list of removed browsers): no browser, and the run hears why.
        if plan.ids.is_empty() && !plan.keep_chrome {
            let why = b.nothing_usable(slug);
            if ticket {
                let mut p = Map::new();
                p.insert("notice".into(), json!(format!("{NO_BROWSER_NOTICE} {why}")));
                let _ = self.tickets.patch(slug, id, p);
            }
            return RunBrowsers { servers: Map::new(), note: Some(crate::prompts::rules::no_browser_on_list_note(&why)), no_chrome: true };
        }
        // A later run that has its browsers again: the earlier run's "no browser" notice goes.
        if ticket && self.get(slug, id).is_some_and(|t| ts(&t, "notice").is_some_and(|n| n.starts_with(NO_BROWSER_NOTICE))) {
            let mut p = Map::new();
            p.insert("notice".into(), Value::Null);
            let _ = self.tickets.patch(slug, id, p);
        }
        let installed = b.board_browsers.chrome_installed();
        let chrome = if plan.keep_chrome { b.chromes.choice_of(Some(picks.as_slice())) } else { None };
        let mut board: Vec<BoardBrowserChoice> = plan
            .missing
            .iter()
            .map(|(pid, note)| BoardBrowserChoice {
                id: pid.clone(),
                name: pid.clone(),
                note: note.clone(),
                server: crate::browsers::board_browsers::server_name(pid),
                available: false,
                why: Some("it was removed from the Browsers window".into()),
                ..Default::default()
            })
            .collect();
        let mut servers = Map::new();
        // The sites each browser is signed in to: from what the board keeps per browser (its sign-ins and its small
        // copied-logins record), never its cookie store; read on the blocking pool.
        let signed: std::collections::HashMap<String, Vec<String>> = {
            let (bbs, ids) = (b.board_browsers.clone(), plan.ids.clone());
            tokio::task::spawn_blocking(move || ids.iter().map(|i| (i.clone(), bbs.signed_in_sites(i))).collect()).await.unwrap_or_default()
        };
        // Last pages: a task's run saves where it was (its ticket, and its schedule) and hears where the last one was;
        // a huddle helper does neither.
        let (pages_dirs, last) = if !ticket || plan.ids.is_empty() || !installed { (Vec::new(), None) } else { self.last_pages_places(slug, id) };
        let mut last_pages: Vec<crate::prompts::rules::LastPages> = Vec::new();
        // Whether any page offered is from this ticket's own last run (else all are from its schedule's last ticket).
        let mut own_pages = false;
        if !plan.ids.is_empty() {
            let kind = if trip { "trip" } else if chat { "chat" } else if lease.starts_with("huddle:") { "huddle" } else { "task" };
            let holder = crate::browsers::board_browsers::Holder { kind, slug: slug.to_string(), id: id.to_string() };
            let token = b.board_browsers.grant(lease, &plan.ids, holder);
            if installed {
                servers = self.browser_servers(&plan.ids, Some(out_dir), Some(&token), &pages_dirs);
                if chat {
                    for server in servers.values_mut() {
                        if let Some(args) = server["args"].as_array_mut() {
                            args.push(json!("--quick-chat"));
                            if trip {
                                args.push(json!("--trip"));
                            }
                        }
                    }
                }
                add_signed_in_args(&mut servers, &plan.ids, &signed, |i| b.board_browsers.get(i).map(|x| x.name));
            }
            for pid in &plan.ids {
                let Some(bb) = b.board_browsers.get(pid) else { continue };
                let note = plan.pick_notes.iter().find(|(i, _)| i == pid).map(|(_, n)| n.clone()).or_else(|| Some(bb.note.clone()).filter(|n| !n.is_empty()));
                board.push(BoardBrowserChoice {
                    id: bb.id.clone(),
                    name: bb.name.clone(),
                    note,
                    server: crate::browsers::board_browsers::server_name(&bb.id),
                    available: installed,
                    why: (!installed).then(|| "Google Chrome isn't installed on this Mac".to_string()),
                    default: bb.default,
                    single: bb.sharing == crate::browsers::board_browsers::Sharing::Single,
                    sites: signed.get(pid).cloned().unwrap_or_default(),
                });
                if let Some((dirs, _)) = &last {
                    let now = ckanban_core::time::now_ms() as u64;
                    let found = dirs.iter().enumerate().map(|(i, d)| (i, crate::browsers::last_pages::load(d, pid, now))).find(|(_, u)| !u.is_empty());
                    if found.as_ref().is_some_and(|(i, _)| *i == 0) {
                        own_pages = true;
                    }
                    let urls = found.map(|(_, u)| u).unwrap_or_default();
                    last_pages.push(crate::prompts::rules::LastPages {
                        name: bb.name.clone(),
                        server: crate::browsers::board_browsers::server_name(&bb.id),
                        single: bb.sharing == crate::browsers::board_browsers::Sharing::Single,
                        pages: urls.iter().map(|u| (crate::browsers::last_pages::page_name(u), u.clone())).collect(),
                    });
                }
            }
        }
        let choice: Option<pt::ChromeChoice> = chrome.and_then(|c| serde_json::from_value(c.to_json()).ok());
        let note = crate::prompts::rules::run_browser_note(choice.as_ref(), &board, plan.any, ai, if trip { crate::prompts::rules::Place::Trip } else if chat { crate::prompts::rules::Place::Chat } else { crate::prompts::rules::Place::Task });
        let from_schedule = !own_pages && last.as_ref().is_some_and(|(_, sched)| *sched);
        let note = match (note, crate::prompts::rules::last_pages_note(&last_pages, from_schedule)) {
            (Some(n), Some(p)) => Some(format!("{n}\n\n{p}")),
            (n, p) => n.or(p),
        };
        // A huddle helper can't take_devices: its tools take the huddle task's turn when it is free.
        let note = if lease.starts_with("huddle:") { note.map(|n| crate::prompts::rules::for_huddle_helper(&n)) } else { note };
        // Claude in Chrome only for a Claude run that keeps the user's own Chrome (or has no board browser at all).
        // Never for a board whose list has none of the user's Chromes (`keep_chrome` only comes from a pick on it).
        let ask = picks.iter().any(|p| p.kind == "ask");
        RunBrowsers { servers, note, no_chrome: !claude || !plan.keep_chrome || (choice.is_none() && !ask) }
    }

    /// Where a ticket's runs save their last pages (`last_pages`): its own folder, then its schedule's when it came
    /// from one; and where to read them back (the ticket's own first, else its schedule's), with whether the ticket
    /// came from a schedule. Reads only this ticket.
    #[allow(clippy::type_complexity)]
    fn last_pages_places(&self, slug: &str, id: &str) -> (Vec<PathBuf>, Option<(Vec<PathBuf>, bool)>) {
        let mut dirs = vec![crate::browsers::last_pages::ticket_dir(&self.tickets.ticket_dir(slug, id))];
        let sched = self.get(slug, id).and_then(|t| ts(&t, "scheduleId").map(str::to_string));
        if let Some(d) = sched.and_then(|s| crate::browsers::last_pages::schedule_dir(&ckanban_core::DataDir::new(self.root.clone()).profile_dir(slug), &s)) {
            dirs.push(d);
        }
        let from_schedule = dirs.len() > 1;
        (dirs.clone(), Some((dirs, from_schedule)))
    }

    /// `contextSession` (R7b, the Context panel): the session `context_spec` would check, without building the chat's
    /// command; None when the ticket has no saved Claude session or its folder is gone. Blocking (looks for the file).
    pub fn context_session(&self, slug: &str, id: &str) -> Option<String> {
        let t = self.get(slug, id)?;
        let sid = ts(&t, "sessionId")?.to_string();
        if !self.context_caps(slug, id).0.context_panel {
            // Another AI: its conversation, once one started (its numbers come from the run log, not its files).
            return crate::provider::conversation_provider(&t.json).is_some().then_some(sid);
        }
        let profile = self.profile(slug)?;
        if !self.session_exists(&sid) {
            return None;
        }
        let cwd = ts(&t, "workdir").or_else(|| ts(&t, "worktree")).or_else(|| profile.get("path").and_then(Value::as_str))?;
        std::path::Path::new(cwd).exists().then_some(sid)
    }

    /// `contextSpec`: what the Context panel needs to run `/context` like the ticket's chat runs (same folder, flags
    /// and environment; the per-run system prompt and cap left out). Blocking.
    pub fn context_spec(&self, slug: &str, id: &str) -> Option<crate::chat::context::ContextSpec> {
        let sid = self.context_session(slug, id)?;
        let (caps, name) = self.context_caps(slug, id);
        if !caps.context_panel {
            // Never Claude's command for another AI: its own last report (`context_total`), else nothing to check.
            if !caps.context_total {
                return None;
            }
            let log = self.tickets.ticket_dir(slug, id).join("activity.jsonl");
            let reported = crate::chat::context::reported_from_log(&log, &sid)
                .ok_or_else(|| format!("{name} hasn't reported how full this chat is yet. It does after its next reply."));
            return Some(crate::chat::context::ContextSpec { session_id: sid, cwd: String::new(), args: Vec::new(), env: Default::default(), reported: Some(reported) });
        }
        // While it works: the model and the rest the reply in progress runs with.
        let t = match self.run_of(slug, id) {
            Some(run) => self.run_ticket(&run)?,
            None => self.get(slug, id)?,
        };
        let profile = self.profile(slug)?;
        let cwd = ts(&t, "workdir").or_else(|| ts(&t, "worktree")).or_else(|| profile.get("path").and_then(Value::as_str)).unwrap_or("").to_string();
        let refine = super::rules::chat_mode_for(&t.status) == "refine";
        let out = self.outputs_dir(slug, id);
        let mut setup = self.run_setup(slug, &t, &profile, refine, &sid, true, None, None, &out.to_string_lossy());
        setup.cwd = cwd.clone().into();
        // Claude-only: the Context panel runs Claude's own `/context` with the chat's command line (`Capabilities::context_panel`).
        let (args, env) = crate::provider::claude::launch_options(&setup);
        Some(crate::chat::context::ContextSpec { session_id: sid, cwd, args, env, reported: None })
    }

    /// The ticket's AI's capabilities and name, for the Context panel (`context_panel`: Claude's `/context`;
    /// `context_total`: only the total the AI reports). An AI the board doesn't have: neither. Blocking.
    pub fn context_caps(&self, slug: &str, id: &str) -> (crate::provider::Capabilities, &'static str) {
        match self.run_provider(slug, id) {
            Ok(p) => (p.capabilities(), crate::provider::provider_name(p.id())),
            Err(_) => (crate::provider::Capabilities::default(), "This AI"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ultracode is the board's alone (2026-12-22): a ticket's saved choice, or its old "ultracode" effort, is ignored.
    #[test]
    fn runs_use_the_boards_ultracode_not_the_tickets() {
        let tk = |v: Value| Tk::from_json(v.as_object().unwrap().clone(), false);
        let board = |v: Value| v.as_object().unwrap().clone();
        let on = board(json!({ "ultracode": true, "effort": "high" }));
        let off = board(json!({ "ultracode": false }));
        let none = board(json!({}));
        assert_eq!(run_options(Some(&tk(json!({ "id": "a", "ultracode": true }))), Some(&off), true), (None, false));
        assert_eq!(run_options(Some(&tk(json!({ "id": "a", "ultracode": true }))), Some(&none), true), (None, false));
        assert_eq!(run_options(Some(&tk(json!({ "id": "a", "ultracode": false }))), Some(&on), true), (Some("high".into()), true));
        // The old "ultracode" effort on a ticket still means xhigh effort, but not ultracode.
        assert_eq!(run_options(Some(&tk(json!({ "id": "a", "effort": "ultracode" }))), Some(&none), true), (Some("xhigh".into()), false));
        // The board's old "ultracode" effort still turns it on.
        assert_eq!(run_options(None, Some(&board(json!({ "effort": "ultracode" }))), true), (Some("xhigh".into()), true));
        // A planning run never gets it.
        assert_eq!(run_options(None, Some(&on), false).1, false);
    }

    #[test]
    fn a_ticket_run_knows_its_name_and_the_desks_rules() {
        let w = desk_words("scout", "");
        assert!(w.starts_with("# You are @scout\n"), "{w}");
        for part in ["at your desk", "only visit", "meeting (huddle)", "what you should remember"] {
            assert!(w.contains(part), "{part}: {w}");
        }
    }

    #[test]
    fn the_shared_folder_rule_goes_inside_the_board_context() {
        let p = shared_folder_note("Hi\n\n<ckanban-context note=\"x\">\n# Rules\n- a\n</ckanban-context>".into());
        assert!(p.ends_with(&format!("- a\n\n# Shared folder\n{}\n</ckanban-context>", crate::prompts::rules::SHARED_FOLDER_RULE)), "{p}");
        let raw = shared_folder_note("just text".into());
        assert!(raw.starts_with("just text\n\n<ckanban-context note=\"Shared folder\">\n# Shared folder\n"), "{raw}");
        assert!(folder_turns_on(json!({ "folderTurns": true }).as_object()));
        assert!(!folder_turns_on(json!({}).as_object()));
        assert!(!folder_turns_on(None));
    }

    #[test]
    fn each_browser_server_hears_the_sites_the_runs_other_browsers_are_signed_in_to() {
        let sn = crate::browsers::board_browsers::server_name;
        let ids: Vec<String> = ["everyday", "work", "empty"].map(String::from).to_vec();
        let mut servers = Map::new();
        for i in &ids {
            servers.insert(sn(i), json!({ "command": "ckanban", "args": ["browser-mcp", "--id", i] }));
        }
        let signed: std::collections::HashMap<String, Vec<String>> = [("everyday".to_string(), vec!["github.com".to_string()]), ("work".to_string(), vec!["notion.so".to_string()])].into();
        add_signed_in_args(&mut servers, &ids, &signed, |i| Some(i.to_uppercase()));
        let arg = |i: &str| -> Value {
            let a = servers[&sn(i)]["args"].as_array().unwrap();
            let at = a.iter().position(|x| x == "--signed-in").expect("has --signed-in");
            serde_json::from_str(a[at + 1].as_str().unwrap()).unwrap()
        };
        assert_eq!(arg("everyday"), json!({ "own": ["github.com"], "others": [{ "name": "WORK", "server": sn("work"), "sites": ["notion.so"] }] }));
        assert_eq!(arg("empty")["own"], json!([]));
        assert_eq!(arg("empty")["others"].as_array().unwrap().len(), 2);
        // A browser alone (or with no other browser signed in anywhere) gets no extra argument.
        let mut one = Map::new();
        one.insert(sn("everyday"), json!({ "command": "ckanban", "args": ["browser-mcp"] }));
        add_signed_in_args(&mut one, &ids[..1], &signed, |_| None);
        assert_eq!(one[&sn("everyday")]["args"], json!(["browser-mcp"]));
    }

    #[test]
    fn each_browser_choice_maps_to_tool_servers_per_ai() {
        let all = vec![("shop-whatsapp".to_string(), false), ("everyday".to_string(), true), ("work".to_string(), false)];
        let ids = |p: &BrowserPlan| p.ids.clone();
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        // Nothing picked or "Any board browser": every board browser, the default first, for every AI.
        for picks in [None, Some(json!([])), Some(json!([{ "kind": "any" }]))] {
            for claude in [true, false] {
                let p = browser_plan(picks.as_ref(), &all, true, claude);
                assert!(p.any && !p.keep_chrome, "{picks:?}");
                assert_eq!(ids(&p), v(&["everyday", "shop-whatsapp", "work"]));
            }
        }
        // "Only these": just those, notes from the pick.
        let only = json!([{ "kind": "board", "id": "work", "note": "Jira" }, { "kind": "board", "id": "gone" }]);
        let p = browser_plan(Some(&only), &all, false, false);
        assert_eq!((ids(&p), p.any, p.keep_chrome), (v(&["work"]), false, false));
        assert_eq!(p.pick_notes, vec![("work".to_string(), "Jira".to_string())]);
        assert_eq!(p.missing, vec![("gone".to_string(), None)]);
        // "My own Chrome": Claude keeps Claude in Chrome while the opt-in is on, and gets no board browser for it.
        for mine in [json!([{ "kind": "chrome", "id": "dev-1" }]), json!([{ "kind": "ask" }])] {
            let p = browser_plan(Some(&mine), &all, true, true);
            assert!(p.keep_chrome && ids(&p).is_empty() && !p.any);
            // The opt-in off, or another AI (Codex, Gemini, Grok): the default board browser instead, never Claude in Chrome.
            for (own, claude) in [(false, true), (true, false), (false, false)] {
                let p = browser_plan(Some(&mine), &all, own, claude);
                assert!(!p.keep_chrome && !p.any);
                assert_eq!(ids(&p), v(&["everyday"]));
            }
        }
        // A Chrome pick with board picks (an old saved choice): those stay and the default joins them in front, the
        // same for Claude (which also keeps Claude in Chrome while the opt-in is on) and another AI.
        let mixed = json!([{ "kind": "chrome", "id": "dev-1" }, { "kind": "board", "id": "work" }]);
        for (own, claude) in [(true, true), (true, false), (false, true), (false, false)] {
            let p = browser_plan(Some(&mixed), &all, own, claude);
            assert_eq!(ids(&p), v(&["everyday", "work"]), "own {own} claude {claude}");
            assert_eq!(p.keep_chrome, own && claude);
        }
        // A board pick that was removed since, with a Chrome pick: the default still joins for every AI.
        let gone = json!([{ "kind": "board", "id": "gone" }, { "kind": "chrome", "id": "dev-1" }]);
        for claude in [true, false] {
            assert_eq!(ids(&browser_plan(Some(&gone), &all, true, claude)), v(&["everyday"]));
        }
        // A listed board browser that is the default is not added twice.
        let with_default = json!([{ "kind": "board", "id": "everyday" }, { "kind": "ask" }]);
        assert_eq!(ids(&browser_plan(Some(&with_default), &all, true, true)), v(&["everyday"]));
        // No board browser at all: nothing to give.
        assert!(browser_plan(None, &[], true, false).ids.is_empty());
    }

    #[test]
    fn planning_fresh_decides_by_size_unless_the_user_chose() {
        // No choice sent (a drag, the phone's move menu, the CLI, move_ticket): the size decides.
        assert!(planning_fresh(None, Some(86_000.0)), "over 50k starts fresh");
        assert!(!planning_fresh(None, Some(9_000.0)), "under keeps the planning chat");
        assert!(!planning_fresh(None, Some(PLANNING_FRESH_TOKENS)), "exactly 50k keeps it");
        assert!(!planning_fresh(None, None), "unknown size keeps it");
        // The tick sent with Apply & start work wins either way.
        assert!(planning_fresh(Some(true), Some(9_000.0)));
        assert!(planning_fresh(Some(true), None));
        assert!(!planning_fresh(Some(false), Some(200_000.0)));
    }

    #[test]
    fn chat_tokens_reads_the_summary_like_auto_fresh() {
        assert_eq!(chat_tokens(Some(&json!({ "cache": { "tokens": 90_000, "coldTokens": 86_000 } }))), Some(86_000.0));
        assert_eq!(chat_tokens(Some(&json!({ "cache": { "tokens": 9_000, "coldTokens": null } }))), Some(9_000.0));
        assert_eq!(chat_tokens(Some(&json!({ "cache": null }))), None);
        assert_eq!(chat_tokens(Some(&json!({}))), None);
        assert_eq!(chat_tokens(None), None);
        assert_eq!(k_tokens(86_400.0), "86k");
        assert_eq!(k_tokens(200.0), "1k");
    }

    #[test]
    fn the_planning_note_points_to_the_chat_tools_and_a_main_ticket_gets_its_status() {
        let plain = crate::prompts::chat::planning_fresh_note(None);
        assert!(plain.contains("search_chat") && plain.contains("read_chat") && plain.contains("Don't read the planning chat up front"));
        assert!(!plain.contains("status.md"));
        let f = pt::FreshFeature { status: Some("Step 2 of 4 done".into()), table: "| a | done |".into(), auto: false };
        let main = crate::prompts::chat::planning_fresh_note(Some(&f));
        assert!(main.starts_with(&plain));
        assert!(main.contains("# Where we are (the feature's status.md)\nStep 2 of 4 done") && main.contains("| a | done |"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn every_task_gets_the_main_tickets_notes_path_only_when_the_file_exists() {
        use super::super::board::{RunLoopDeps, RunLoopOptions};
        use crate::api::StandIn;
        use crate::core::{Core, Services};
        use crate::families::Families;
        use crate::git::landing::Git;
        use crate::git::ops::mem::MemBoard;

        let d = tempfile::tempdir().unwrap();
        let project = d.path().join("project");
        std::fs::create_dir_all(d.path().join("profiles/b/tickets")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        let profile = json!({ "name": "B", "slug": "b", "path": project, "workspace": "folder", "createdAt": "2026-11-01T00:00:00.000Z" });
        std::fs::write(d.path().join("profiles/b/profile.json"), profile.to_string()).unwrap();
        let mem = MemBoard::default();
        mem.profiles.lock().push(profile);
        let core = Core::new(d.path(), Services::stand_ins());
        let runs = RunLoop::new(RunLoopDeps {
            root: d.path().to_path_buf(),
            tickets: core.tickets.clone(),
            bus: core.bus.clone(),
            families: Families::new(core.tickets.clone(), core.reads.clone()),
            git: Git::new(d.path(), Arc::new(mem)),
            sessions: Arc::new(StandIn),
            huddles: Arc::new(StandIn),
            browsers: None,
            devices: Arc::new(StandIn),
            satellite: Arc::new(StandIn),
            opts: RunLoopOptions::new("claude"),
        });
        let make = |title: &str, fields: Value| {
            let mut m = serde_json::Map::new();
            m.insert("title".into(), title.into());
            m.insert("body".into(), "".into());
            let id = core.tickets.create("b", m).unwrap().id.clone();
            core.tickets.patch("b", &id, fields.as_object().unwrap().clone()).unwrap();
            id
        };
        let main = make("Main", json!({ "main": true, "status": "review" }));
        let task = make("Task", json!({ "tool": true, "kind": "group", "partOf": main, "status": "in_progress" }));
        let sub = make("Sub task", json!({ "tool": true, "kind": "build", "parentId": task, "status": "ready" }));
        let notes_of = |id: &str| {
            let t = runs.tickets.list("b").get(id).cloned().unwrap();
            match runs.role_of("b", &t, "plain", true) {
                Some(RunRole::Tool(r)) => (r.parent.id.clone(), r.main.id.clone(), r.notes_path.clone()),
                other => panic!("not a tool role: {other:?}"),
            }
        };
        // No notes file yet: no path.
        assert_eq!(notes_of(&sub).2, None);
        assert_eq!(runs.families.notes_of("b", &main), None);
        let file = runs.outputs_dir("b", &main).join("notes.md");
        std::fs::write(&file, "# Notes\n").unwrap();
        let want = Some(file.to_string_lossy().into_owned());
        assert_eq!(runs.families.notes_of("b", &main), want);
        // A task right under the main ticket, and one started under another task: both get the main ticket's notes.
        assert_eq!(notes_of(&task), (main.clone(), main.clone(), want.clone()));
        assert_eq!(notes_of(&sub), (task.clone(), main.clone(), want.clone()));
    }
}

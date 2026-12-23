//! A ticket's family routes in board mode (`src/api/ticket-info.ts`, `ticket-actions.ts`): `GET family`,
//! `GET family-view`, `GET`/`POST status`, `POST status/notes`, `POST own-work`, `POST gather`, `POST plan`,
//! `merge-into-main` and `land` over R6's landing (`git::landing::Git`), `POST note` (Claude's short note on its card) `POST run-plan` (its live checklist, `run_plan.rs`)
//! and `snippet-offer` (the offer to save steps as a snippet, `runloop/snippet_offer.rs`).
//! Called from the write routes (`tickets::routes::Writes`) after the board and the ticket were found.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use super::board::{Families, FeatureStatus};
use crate::index::family::{family_of, feature_root};
use crate::index::view::attention_of;
use crate::tickets::rights::{Who, is_manager, split_run};
use crate::runloop::snippet_offer;
use crate::tickets::routes::{Reply, Req, body_obj};
use crate::tickets::writer::{Refusal, bad};

/// Whether these routes answer `method` on a ticket's sub-path (`parts` after the ticket id).
pub fn wanted(method: &str, rest: &[&str]) -> bool {
    matches!(
        (method, rest),
        ("GET", ["family"]) | ("GET", ["family-view"]) | ("GET" | "POST", ["status"]) | ("POST", ["status", "notes"]) | ("POST", ["own-work" | "gather" | "plan" | "merge-into-main" | "land" | "note" | "run-plan"]) | ("POST" | "PUT", ["snippet-offer"])
    )
}

fn json_ok(v: Value) -> Result<Reply, Refusal> {
    Ok(Reply::Json(200, v))
}

/// The ticket of the run that sent the request, when it is on this board.
fn own_run(req: &Req, slug: &str) -> Option<String> {
    let (s, id) = split_run(req.run.as_deref()?);
    (s == slug && !id.is_empty()).then_some(id)
}

/// How a change by a run or chat of this board is credited; None for the user.
fn credit(f: &Families, req: &Req, slug: &str) -> Option<String> {
    let who = Who { tickets: &f.tickets, hooks: f.tickets.hooks() };
    req.live.as_ref().map(|l| who.by(l, slug))
}

/// A tool that works on the caller's own ticket (its card's note, its plan): only from that ticket, on this board.
fn from_ticket(req: &Req, slug: &str, id: &str, what: &str) -> Result<(), Refusal> {
    if req.agent.is_none() && req.own_run(slug, id) { Ok(()) } else { Err((403, format!("{what} works only from the ticket's own run or chat"))) }
}

fn same_feature(f: &Families, slug: &str, a: &str, b: &str) -> bool {
    let list = f.tickets.list(slug);
    let ra = feature_root(&list, a).map(|i| list.at(i).id.clone());
    ra.is_some() && ra == feature_root(&list, b).map(|i| list.at(i).id.clone())
}

/// The answer to a family route on ticket `id` of board `slug`.
pub fn answer(f: &Arc<Families>, req: &Req, slug: &str, id: &str, rest: &[&str]) -> Result<Reply, Refusal> {
    match (req.method.as_str(), rest) {
        ("GET", ["family"]) => family(f, slug, id),
        ("GET", ["family-view"]) => family_view(f, slug, id),
        ("GET", ["status"]) => {
            let s = f.feature_status(slug, id).map_err(bad)?;
            json_ok(Value::Object(s.to_json()))
        }
        ("POST", ["status"]) => update_status(f, req, slug, id),
        ("POST", ["status", "notes"]) => {
            req.no_strangers("Adding a note to the status")?;
            let b = body_obj(req)?;
            let text = match b.get("text") {
                None | Some(Value::Null) => String::new(),
                v => super::plan::tpl(v),
            };
            let s = f.add_status_note(slug, id, &text).map_err(bad)?;
            json_ok(Value::Object(s.to_json()))
        }
        ("POST", ["own-work"]) => {
            req.no_strangers("Making a task its own work")?;
            let t = f.make_own_work(slug, id).map_err(bad)?;
            if let Some(by) = credit(f, req, slug) {
                f.tickets.note(slug, id, &format!("Made its own work {by}."));
            }
            json_ok(f.view(slug, &t))
        }
        ("POST", ["gather"]) => gather(f, req, slug, id),
        // set_note: a ticket's own run writes one short line for its card ("did X, next is Y").
        ("POST", ["note"]) => {
            from_ticket(req, slug, id, "set_note")?;
            let b = body_obj(req)?;
            let text = card_note(b.get("text")).map_err(|e| (400, e))?;
            let now = crate::tickets::writer::now();
            // Read the ticket as it was before this note in the same write, for the stale-plan reminder.
            let mut reminder = None;
            let t = f.tickets.update_with(slug, id, |cur| {
                if text.is_some() {
                    reminder = super::run_plan::note_reminder(cur, &now);
                }
                let mut p = Map::new();
                p.insert("runNoteAt".into(), if text.is_some() { super::run_plan::note_time(cur, &now).into() } else { Value::Null });
                p.insert("runNote".into(), text.map(Value::from).unwrap_or(Value::Null));
                Ok(p)
            })?;
            json_ok(json!({ "note": t.json.get("runNote").cloned().unwrap_or(Value::Null), "planReminder": reminder }))
        }
        // set_plan: a ticket's own run keeps its live checklist (`runPlan`), the whole list each call.
        ("POST", ["run-plan"]) => {
            from_ticket(req, slug, id, "set_plan")?;
            let b = body_obj(req)?;
            let items = super::run_plan::plan_items(b.get("items")).map_err(|e| (400, e))?;
            let now = crate::tickets::writer::now();
            let t = f.tickets.update_with(slug, id, |cur| Ok(super::run_plan::plan_patch(cur, items, &super::run_plan::plan_time(cur, &now))))?;
            json_ok(json!({ "runPlan": t.json.get("runPlan").cloned().unwrap_or(Value::Null) }))
        }
        // propose_snippet: a ticket's own run looks at what an offer is compared with (steps alone), then makes it.
        ("POST", ["snippet-offer"]) => {
            from_ticket(req, slug, id, "propose_snippet")?;
            let b = body_obj(req)?;
            let root = &f.tickets.root;
            let making = ["name", "earlierTicket", "checked"].iter().any(|k| b.get(*k).is_some_and(|v| !v.is_null()));
            if !making {
                return json_ok(snippet_offer::look(&f.tickets, root, slug, id, &b)?);
            }
            Ok(Reply::Json(201, snippet_offer::offer(&f.tickets, root, slug, id, &b)?))
        }
        // The card's Save snippet and Not now.
        ("PUT", ["snippet-offer"]) => {
            req.live_or("Answering an offer to save steps", &*req.user)?;
            let t = snippet_offer::answer(&f.tickets, &f.tickets.root, slug, id, &body_obj(req)?)?;
            json_ok(f.view(slug, &t))
        }
        // Starting a plan starts its main ticket's work: the same guard as any other start.
        ("POST", ["plan"]) if body_obj(req).is_ok_and(|b| matches!(b.get("action").and_then(Value::as_str), Some("start" | "resume"))) => {
            Who { tickets: &f.tickets, hooks: f.tickets.hooks() }.starting(req.caller(), slug, id, false, || plan(f, req, slug, id))
        }
        ("POST", ["plan"]) => plan(f, req, slug, id),
        // merge_into_main: fast-forwards its main ticket's copy (R6's landing).
        ("POST", ["merge-into-main"]) => {
            req.own_or_live(slug, id, "Merging a task into its main ticket's copy")?;
            let git = f.landing().ok_or_else(|| (503, "the board is still starting; try again in a moment".to_string()))?;
            let message = crate::tickets::writer::block(git.merge_into_main(slug, id)).map_err(|e| (409, e))?;
            json_ok(json!({ "message": message }))
        }
        // land_milestone: lands a main ticket's copy.
        ("POST", ["land"]) => {
            req.own_or_live(slug, id, "Landing a feature")?;
            let b = body_obj(req)?;
            let summary = match b.get("summary") {
                None | Some(Value::Null) => String::new(),
                v => super::plan::tpl(v),
            };
            let git = f.landing().ok_or_else(|| (503, "the board is still starting; try again in a moment".to_string()))?;
            let message = crate::tickets::writer::block(git.land_milestone(slug, id, &summary)).map_err(|e| (409, e))?;
            json_ok(json!({ "message": message }))
        }
        _ => Err((404, "not found".into())),
    }
}

/// The longest card note, in characters: one line on a desktop card, two on a phone.
pub const CARD_NOTE_MAX: usize = 120;

/// A card note as saved: one line, spaces squeezed; None clears it. Too long or not text is refused.
pub fn card_note(v: Option<&Value>) -> Result<Option<String>, String> {
    let raw = match v {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(s)) => s,
        Some(_) => return Err("text must be one short line of text".into()),
    };
    let text = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return Ok(None);
    }
    let n = text.chars().count();
    if n > CARD_NOTE_MAX {
        return Err(format!("the note is {n} characters; keep it to {CARD_NOTE_MAX} or fewer, like \"Built the board tool; next: the card line\""));
    }
    Ok(Some(text))
}

/// `GET .../family`: the whole family from the top ticket down, with each one's session and last result.
fn family(f: &Families, slug: &str, id: &str) -> Result<Reply, Refusal> {
    let list = f.tickets.list(slug);
    let profile = ckanban_core::DataDir::new(f.tickets.root().to_path_buf()).profile(slug).map(|p| p.record.0).unwrap_or_default();
    let rows: Vec<Value> = family_of(&list, id)
        .into_iter()
        .map(|r| {
            let t = list.at(r.idx);
            let mut m = Map::new();
            m.insert("id".into(), t.id.clone().into());
            m.insert("title".into(), t.json.get("title").cloned().unwrap_or(Value::Null));
            m.insert("status".into(), t.json.get("status").cloned().unwrap_or(Value::Null));
            m.insert("depth".into(), r.depth.into());
            let how = r.how.map(|h| match h.word() {
                "chat" => "from chat",
                w => w,
            });
            m.insert("how".into(), how.map(Value::from).unwrap_or(Value::Null));
            let parent = if r.depth > 0 { t.parent_link().map(|(p, _)| Value::from(p)).unwrap_or(Value::Null) } else { Value::Null };
            m.insert("parent".into(), parent);
            if r.depth > 0 && t.main {
                m.insert("subFeature".into(), true.into());
            } else if t.tool {
                m.insert("task".into(), true.into());
                if t.show_true {
                    m.insert("showOnBoard".into(), true.into());
                }
            } else if t.show_false {
                m.insert("showOnBoard".into(), false.into());
            }
            // JSON.stringify leaves out what the file doesn't have (undefined).
            if let Some(s) = t.json.get("sessionId") {
                m.insert("sessionId".into(), s.clone());
            }
            let sid = t.s("sessionId").filter(|s| !s.is_empty());
            let resume = sid.map(|sid| {
                let dir = [t.get("workdir"), t.get("worktree"), profile.get("path")].into_iter().flatten().find(|v| !v.is_null());
                crate::prompts::planning::resume_command(crate::provider::terminal::session_ai(&t.json), &super::plan::tpl(dir), sid)
            });
            m.insert("resumeCommand".into(), resume.map(Value::from).unwrap_or(Value::Null));
            if let Some(p) = t.json.get("prUrl") {
                m.insert("prUrl".into(), p.clone());
            }
            if let Some(u) = t.json.get("updatedAt") {
                m.insert("updatedAt".into(), u.clone());
            }
            m.insert("runPlan".into(), t.json.get("runPlan").cloned().unwrap_or(Value::Null));
            // Only when the task's runs counted tool time (a run made a tool call), so rows without it read as they always did.
            if let Some(r) = t.json.get("runTools").filter(|r| !r.is_null()) {
                m.insert("runTools".into(), r.clone());
            }
            let last = f.reads.viewer.comments.last_ai(&f.tickets.ticket_dir(slug, &t.id));
            m.insert("result".into(), last.map(Value::from).unwrap_or(Value::Null));
            Value::Object(m)
        })
        .collect();
    json_ok(Value::Array(rows))
}

/// `resolveRun`'s model and effort: the ticket's, else the board's.
fn resolve_run(t: &crate::index::ticket::Tk, p: &Map<String, Value>) -> (Value, Value) {
    let text = |v: Option<&Value>| v.and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    let model = text(t.get("model")).or_else(|| text(p.get("model")));
    let level = |v: Option<&Value>| text(v).map(|e| if e == "ultracode" { "xhigh".to_string() } else { e });
    let effort = level(t.get("effort")).or_else(|| level(p.get("effort")));
    (model.map(Value::from).unwrap_or(Value::Null), effort.map(Value::from).unwrap_or(Value::Null))
}

/// `GET .../family-view`: the Family tab's rows (model, cost, needs you, last summary, finished, report).
fn family_view(f: &Families, slug: &str, id: &str) -> Result<Reply, Refusal> {
    let list = f.tickets.list(slug);
    let profile = ckanban_core::DataDir::new(f.tickets.root().to_path_buf()).profile(slug).map(|p| p.record.0).unwrap_or_default();
    let live = &*f.reads.live;
    let mut rows = Vec::new();
    for r in family_of(&list, id) {
        let t = list.at(r.idx);
        let mut m = Map::new();
        m.insert("id".into(), t.id.clone().into());
        m.insert("depth".into(), r.depth.into());
        let parent = if r.depth > 0 { t.parent_link().map(|(p, _)| Value::from(p)).unwrap_or(Value::Null) } else { Value::Null };
        m.insert("parent".into(), parent);
        if r.depth > 0 && t.main {
            m.insert("subFeature".into(), true.into());
            m.insert("tasks".into(), f.tickets.tool_tickets(slug, &t.id).len().into());
        }
        let (model, effort) = resolve_run(t, &profile);
        m.insert("model".into(), model);
        m.insert("effort".into(), effort);
        m.insert("costUsd".into(), ckanban_core::jsnum::num(live.cost(slug, &t.id) + live.huddle_spend(slug, &t.id)));
        let session = t.s("sessionId").filter(|s| !s.is_empty()).and_then(|s| live.session(s));
        let (attention, _) = attention_of(f.tickets.root(), slug, &list, t, live, session.as_ref());
        let needs = !attention.is_null() && attention.get("kind").and_then(Value::as_str) != Some("review");
        m.insert("needsYou".into(), needs.into());
        let last = f.reads.viewer.comments.last_ai(&f.tickets.ticket_dir(slug, &t.id));
        m.insert("summary".into(), last.map(Value::from).unwrap_or(Value::Null));
        let finished = if live.running(slug, &t.id) {
            Value::Null
        } else {
            [t.get("runEndedAt"), t.get("doneAt")].into_iter().flatten().find(|v| !v.is_null()).cloned().unwrap_or(Value::Null)
        };
        m.insert("finishedAt".into(), finished);
        let report = f.tickets.ticket_dir(slug, &t.id).join("outputs").join("report.md").exists();
        m.insert("report".into(), report.into());
        rows.push(Value::Object(m));
    }
    json_ok(Value::Array(rows))
}

fn is_pr_url(u: &str) -> bool {
    let Some(rest) = u.strip_prefix("https://github.com/") else { return false };
    let p: Vec<&str> = rest.split('/').collect();
    let part = |s: &str| !s.is_empty() && !s.chars().any(crate::index::text::is_space);
    p.len() == 4 && part(p[0]) && part(p[1]) && p[2] == "pull" && !p[3].is_empty() && p[3].chars().all(|c| c.is_ascii_digit())
}

/// `POST .../status` (update_status): the user, or any working run or chat.
fn update_status(f: &Families, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
    if req.agent.is_some() {
        // A remote agent (a key through /mcp) has no run, so the run check below wouldn't stop it; it may not write a
        // feature's status or its pull request links (they feed the PR checker).
        return Err((403, "remote agents can't change a feature's status".into()));
    }
    // Its own feature's runs keep the status as part of their work; anybody else is named on the ticket.
    let of_feature = !req.huddle && own_run(req, slug).is_some_and(|c| same_feature(f, slug, &c, id));
    if !of_feature {
        req.no_strangers("Updating a feature's status")?;
    }
    let by = credit(f, req, slug).filter(|_| !of_feature);
    let b = body_obj(req)?;
    let mut patch: Vec<(String, Option<String>)> = Vec::new();
    for k in super::status::STATUS_FIELDS {
        match b.get(k) {
            None => {}
            Some(Value::Null) => patch.push((k.into(), None)),
            Some(Value::String(s)) => patch.push((k.into(), Some(s.clone()))),
            Some(_) => return Err(bad(format!("{k} must be text or null"))),
        }
    }
    let mut notes: Option<Vec<(String, Option<String>)>> = None;
    if let Some(n) = b.get("prNotes") {
        let Value::Object(n) = n else { return Err(bad("prNotes must map pull request URLs to a short note")) };
        let fs = f.feature_status(slug, id).map_err(bad)?;
        let prs: Vec<String> = fs.facts.get("prs").and_then(Value::as_array).into_iter().flatten().filter_map(|p| p.get("url").and_then(Value::as_str).map(str::to_string)).collect();
        notes = Some(
            n.iter()
                .filter(|(u, _)| prs.contains(u))
                .take(100)
                .map(|(u, v)| (u.clone(), v.as_str().map(str::to_string)))
                .collect(),
        );
    }
    let mut added_prs = false;
    if let Some(prs) = b.get("prs") {
        let list = match prs {
            Value::Array(a) if a.iter().all(|u| u.as_str().is_some_and(is_pr_url)) => a.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>(),
            _ => return Err(bad("prs must be a list of GitHub pull request URLs, e.g. https://github.com/owner/repo/pull/12")),
        };
        let board = f.tickets.list(slug);
        if let (Some(top), false) = (feature_root(&board, id).map(|i| board.tickets[i].clone()), list.is_empty()) {
            let urls: Vec<String> = list.into_iter().take(20).collect();
            // Worked out from the file under the board's lock, so a PR list written meanwhile (the PR poller, a
            // landing) isn't lost.
            f.change(slug, &top.id, |meta| {
                let add = crate::git::pr::add_prs(&Value::Object(meta.clone()), &urls);
                Ok(add.contains_key("prs").then_some(add))
            })
            .map_err(bad)?;
            added_prs = true;
        }
    }
    if patch.is_empty() && notes.is_none() && !added_prs {
        return Err(bad("nothing to update: pass goal, done, broken, waiting, next, prNotes or prs"));
    }
    let (s, markdown): (FeatureStatus, String) = f.update_status(slug, id, &patch, notes.as_deref()).map_err(bad)?;
    if let Some(by) = &by {
        f.tickets.note(slug, &s.top.id, &format!("Status updated {by}."));
    }
    let mut out = s.to_json();
    out.insert("markdown".into(), markdown.into());
    json_ok(Value::Object(out))
}

/// `POST .../gather`: the user (Family tab), or a working run or chat (credited when it isn't the feature's own).
fn gather(f: &Families, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
    req.no_strangers("Gathering tickets")?;
    let by = credit(f, req, slug).filter(|_| req.huddle || !own_run(req, slug).is_some_and(|c| same_feature(f, slug, &c, id)));
    let b = body_obj(req)?;
    let Some(Value::Array(items)) = b.get("tickets").filter(|t| t.as_array().is_some_and(|a| !a.is_empty())) else {
        return Err(bad("tickets must list { id, group } entries"));
    };
    let text = |v: Option<&Value>| v.and_then(Value::as_str).map(crate::index::text::js_trim).filter(|s| !s.is_empty()).map(str::to_string);
    let items: Vec<(String, Option<String>)> = items.iter().filter_map(|x| text(x.get("id")).map(|i| (i, text(x.get("group"))))).collect();
    if b.get("hide").is_some_and(|h| !h.is_boolean()) {
        return Err(bad("hide must be true or false"));
    }
    let new_group = b.get("newGroup").and_then(Value::as_str);
    let r = f.gather(slug, id, &items, new_group, by.as_deref(), b.get("hide") == Some(&Value::Bool(true))).map_err(bad)?;
    let views: Vec<Value> = r.gathered.iter().map(|t| f.view(slug, t)).collect();
    json_ok(json!({
        "gathered": views, "movedUp": r.moved_up, "skipped": r.skipped,
        "group": r.group.as_ref().map(|g| f.view(slug, g)).unwrap_or(Value::Null), "kept": r.kept,
    }))
}

/// `POST .../plan`: start, pause, resume or mark done a manager's plan.
fn plan(f: &Families, req: &Req, slug: &str, id: &str) -> Result<Reply, Refusal> {
    let b = body_obj(req)?;
    let action = b.get("action").and_then(Value::as_str).unwrap_or("");
    let starts = action == "start" || action == "resume";
    let t = f.tickets.get(slug, id).ok_or_else(|| (404, format!("ticket {id} not found")))?;
    if starts && !is_manager(&t) {
        return Err(bad("only a main ticket runs tickets of its own: turn this ticket into a main ticket first"));
    }
    req.no_strangers("Changing a ticket's plan")?;
    let own = req.own_run(slug, id);
    let by = if own { Some("by the planner".to_string()) } else { credit(f, req, slug) };
    let out = match action {
        "pause" => f.pause_plan(slug, id),
        "start" | "resume" => f.start_plan(slug, id, by.as_deref(), None),
        "done" => f.mark_plan_done(slug, id),
        _ => return Err(bad("action must be start, pause, resume or done")),
    }
    .map_err(bad)?;
    if let Some(by) = by.filter(|_| !starts) {
        f.tickets.note(slug, id, &format!("Plan {} {by}.", if action == "pause" { "paused" } else { "marked done" }));
    }
    let now = f.tickets.get(slug, id).unwrap_or(out);
    json_ok(f.view(slug, &now))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pr_urls() {
        assert!(is_pr_url("https://github.com/o/r/pull/12"));
        assert!(!is_pr_url("https://github.com/o/r/pull/x"));
        assert!(!is_pr_url("https://example.com/x"));
        assert!(!is_pr_url("https://github.com/o/r/pull/12/files"));
    }

    #[test]
    fn card_notes() {
        assert_eq!(card_note(Some(&json!("  Did X;\n next is   Y "))).unwrap().as_deref(), Some("Did X; next is Y"));
        assert_eq!(card_note(Some(&json!("   "))).unwrap(), None);
        assert_eq!(card_note(None).unwrap(), None);
        assert_eq!(card_note(Some(&Value::Null)).unwrap(), None);
        assert!(card_note(Some(&json!(5))).is_err());
        assert!(card_note(Some(&json!("é".repeat(CARD_NOTE_MAX)))).is_ok());
        assert!(card_note(Some(&json!("a".repeat(CARD_NOTE_MAX + 1)))).unwrap_err().contains("121 characters"));
    }
}

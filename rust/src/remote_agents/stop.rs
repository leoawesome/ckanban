//! A revoke stops the runs its agent started (`api::Stopper`): only the tickets the agent's calls could have started
//! a run on are looked at (`Agent::tickets`, at most `TICKETS_KEEP`), never every ticket. A run counts as the agent's
//! when the ticket's `startedBy` still names it (`{"remoteAgent": <name>}`, written by the board when the agent
//! starts a run): a run the user or a board run started since then is left alone. Each is stopped as the user's Stop
//! does (`RunLoop::stop`), and its ticket gets a note. A ticket the agent moved to Ready (or made in Ready) that still
//! waits for a free slot isn't running yet: it goes back to Backlog (`RunLoop::unqueue`) with a note, so it never
//! starts. "The agent queued it" is the same `startedBy` check: the board writes `{"remoteAgent": <name>}` when the
//! agent moves a ticket to Ready or makes one there, and a later move to Ready by the user clears it (a board run's
//! sets its own chain), so a ticket someone else queued since is left alone.

use std::collections::HashSet;
use std::path::Path;

use ckanban_board::runloop::RunLoop;

use super::Touched;

/// The note on a ticket whose run a revoke stopped.
pub fn note(name: &str) -> String {
    format!("Run stopped because the remote agent \"{name}\" was revoked.")
}

/// Stops the still-working runs `name` started among `tickets` and moves the Ready tickets it queued that wait for a
/// slot back to Backlog; (runs stopped, tickets moved). A ticket with no known board is looked for on every board.
/// Blocking.
pub fn stop_runs(runs: &RunLoop, root: &Path, name: &str, tickets: &[Touched]) -> (usize, usize) {
    let boards: Vec<String> = if tickets.iter().any(|t| t.profile.is_none()) {
        ckanban_core::DataDir::new(root).list_profiles().map(|ps| ps.iter().filter_map(|p| p.slug().map(str::to_string)).collect()).unwrap_or_default()
    } else {
        vec![]
    };
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let (mut stopped, mut queued) = (0, 0);
    for t in tickets {
        let slugs = match &t.profile {
            Some(p) => std::slice::from_ref(p),
            None => boards.as_slice(),
        };
        for slug in slugs {
            if !seen.insert((slug.clone(), t.ticket.clone())) {
                continue;
            }
            let Some(tk) = runs.tickets.get(slug, &t.ticket) else { continue };
            if started_by(tk.get("startedBy")) != Some(name) {
                continue;
            }
            if tk.status == "ready" && runs.unqueue(slug, &t.ticket, |now| started_by(now.get("startedBy")) == Some(name)) {
                runs.note(slug, &t.ticket, &queued_note(name));
                queued += 1;
            } else if runs.stop(slug, &t.ticket) {
                runs.note(slug, &t.ticket, &note(name));
                stopped += 1;
            }
        }
    }
    (stopped, queued)
}

/// The note on a waiting Ready ticket a revoke moved back to Backlog.
pub fn queued_note(name: &str) -> String {
    format!("Moved back to Backlog because the remote agent \"{name}\" was revoked.")
}

/// The remote agent a ticket's `startedBy` names, if any.
fn started_by(v: Option<&serde_json::Value>) -> Option<&str> {
    v.and_then(|b| b.get("remoteAgent")).and_then(serde_json::Value::as_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_an_agents_own_start_counts() {
        assert_eq!(started_by(Some(&json!({ "remoteAgent": "Grok" }))), Some("Grok"));
        assert_eq!(started_by(Some(&json!({ "ticketId": "t_1", "depth": 1 }))), None);
        assert_eq!(started_by(Some(&serde_json::Value::Null)), None);
        assert_eq!(started_by(None), None);
        assert_eq!(note("Grok"), "Run stopped because the remote agent \"Grok\" was revoked.");
        assert_eq!(queued_note("Grok"), "Moved back to Backlog because the remote agent \"Grok\" was revoked.");
    }
}

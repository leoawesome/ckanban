//! The teammates that run on one AI, and putting them on another: for removing an AI (`teammates/ais.rs`). Hidden ones
//! count, since their jobs and desks go on. All of them change in one write of `index.json`.
use super::*;
use crate::team::store::{Fail, Team};
use serde_json::json;

/// A teammate that runs on the AI.
#[derive(Clone, Debug)]
pub struct OnAi {
    pub id: String,
    pub handle: String,
    pub label: String,
    pub hidden: bool,
    pub agent: Agent,
    /// It is only the AI by its own name: called like it, with no instructions of its own.
    pub plain: bool,
}

/// One teammate's change of AI: `{ "id", "was", "now" }`, both an `Agent`.
fn change_of(v: &Value) -> Option<(&str, Agent, Agent)> {
    let agent = |k: &str| serde_json::from_value::<Agent>(v[k].clone()).ok();
    Some((v["id"].as_str()?, agent("was")?, agent("now")?))
}

impl Store {
    fn on_ai(&self, ai: &str) -> io::Result<Vec<OnAi>> {
        let i = self.current()?;
        let on = i.bots.iter().filter(|b| b.profile.agent.provider == ai);
        on.map(|b| {
            let own = self.get(&b.id, Page::Soul)?;
            Ok(OnAi {
                id: b.id.clone(),
                handle: b.profile.name.clone(),
                label: b.profile.label.clone(),
                hidden: i.routing.hidden.contains(&b.id),
                agent: b.profile.agent.clone(),
                plain: b.profile.name == ai && own.text.trim().is_empty(),
            })
        })
        .collect()
    }

    /// Whoever doesn't run on what the change says any more stays as it is.
    fn put_agents(&self, changes: &[Value], back: bool) -> io::Result<()> {
        self.change_now(|i| {
            let revision = i.revision;
            for (id, was, now) in changes.iter().filter_map(change_of) {
                let (from, to) = if back { (now, was) } else { (was, now) };
                if let Some(b) = i.bots.iter_mut().find(|b| b.id == id && b.profile.agent == from && from != to) {
                    b.profile.agent = to;
                    b.generation = revision;
                }
            }
            Ok(())
        })
    }
}

impl Team {
    pub fn teammates_on(&self, ai: &str) -> Result<Vec<OnAi>, Fail> {
        self.registry().on_ai(ai).map_err(|e| Fail::new(409, e.to_string()))
    }

    /// What `teammate` becomes on the AI `to`: that AI's default model and the closest effort it has.
    pub fn switched(teammate: &OnAi, to: &str, ais: &[AiInfo]) -> Value {
        let (model, effort) = crate::provider::choice::switch_ai(ais.iter().find(|a| a.id == to), teammate.agent.effort.as_deref());
        json!({ "id": teammate.id, "handle": teammate.handle, "was": teammate.agent, "now": Agent { provider: to.into(), model, effort } })
    }

    /// Puts teammates on another AI (`switched`), or with `back` on the one they had. One somebody changed since stays.
    pub fn switch_agents(&self, changes: &[Value], back: bool) -> Result<(), Fail> {
        if changes.is_empty() {
            return Ok(());
        }
        let _n = self.naming_closed();
        self.registry().put_agents(changes, back).map_err(|e| Fail::new(500, e.to_string()))?;
        self.kept_who.lock().clear();
        Ok(())
    }
}

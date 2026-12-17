//! A chat's permission to add a teammate lasts for one reply. A run header alone
//! cannot tell the daemon whether the user or an automatic job started it.
use parking_lot::Mutex;
use std::{collections::HashMap, sync::LazyLock};

static LIVE: LazyLock<Mutex<HashMap<String, (bool, String)>>> = LazyLock::new(Default::default);

pub struct TeamPass(String);

impl TeamPass {
    pub(crate) fn issue(identity: &mut crate::provider::Identity) -> Option<Self> {
        let quick = identity.quick_chat.is_some();
        let owner = identity.quick_chat.as_ref().or(identity.ticket.as_ref())?;
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).ok()?;
        let key: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        LIVE.lock().insert(key.clone(), (quick, owner.clone()));
        identity.team_pass = Some(key.clone());
        Some(Self(key))
    }
}

impl Drop for TeamPass {
    fn drop(&mut self) {
        LIVE.lock().remove(&self.0);
    }
}

pub fn matches(key: &str, board: &str, run: Option<&str>, quick: Option<&str>) -> bool {
    LIVE.lock().get(key).is_some_and(|(q, owner)| {
        owner.split_once('/').is_some_and(|(slug, _)| slug == board)
            && if *q { run.is_none() && quick == Some(owner.as_str()) } else { quick.is_none() && run == Some(owner.as_str()) }
    })
}

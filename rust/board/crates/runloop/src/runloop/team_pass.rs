//! A chat's permission to add a teammate or change the memory lasts for one reply. A run header alone
//! cannot tell the daemon whether the user or an automatic job started it.
use parking_lot::Mutex;
use std::{collections::HashMap, sync::LazyLock};

/// By key: a quick chat's, whose it is, and whether the reply is to a message the user typed.
static LIVE: LazyLock<Mutex<HashMap<String, (bool, String, bool)>>> = LazyLock::new(Default::default);

pub struct TeamPass(String);

impl TeamPass {
    pub(crate) fn issue(identity: &mut crate::provider::Identity, typed: bool) -> Option<Self> {
        let quick = identity.quick_chat.is_some();
        let owner = identity.quick_chat.as_ref().or(identity.ticket.as_ref())?;
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).ok()?;
        let key: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        LIVE.lock().insert(key.clone(), (quick, owner.clone(), typed));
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
    LIVE.lock().get(key).is_some_and(|(q, owner, _)| {
        owner.split_once('/').is_some_and(|(slug, _)| slug == board)
            && if *q { run.is_none() && quick == Some(owner.as_str()) } else { quick.is_none() && run == Some(owner.as_str()) }
    })
}

/// Whether the reply with this pass answers a message the user typed: a ready reply or a form's answer is not one. Only
/// such a reply may change what the teammates remember.
pub fn typed(key: &str) -> bool {
    LIVE.lock().get(key).is_some_and(|(_, _, typed)| *typed)
}

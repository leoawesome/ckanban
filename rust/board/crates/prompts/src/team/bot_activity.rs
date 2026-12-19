//! Only active sessions and in-flight upkeep hold entries. One Team spans all boards.
use parking_lot::{Mutex, MutexGuard};
use std::{collections::HashMap, sync::Arc};

#[derive(Default)]
struct State {
    sessions: usize,
    generation: u64,
}

#[derive(Default)]
pub struct Activity(Mutex<HashMap<String, (usize, Arc<Mutex<State>>)>>);

pub struct Session(Watch);
pub struct Watch {
    activity: Arc<Activity>,
    id: String,
    state: Arc<Mutex<State>>,
    generation: u64,
}

impl Activity {
    fn watch(self: &Arc<Self>, id: &str) -> Watch {
        let mut entries = self.0.lock();
        let (owners, state) = entries.entry(id.to_owned()).or_default();
        *owners += 1;
        let state = state.clone();
        Watch {
            activity: self.clone(),
            id: id.to_owned(),
            state,
            generation: 0,
        }
    }

    pub fn start(self: &Arc<Self>, id: &str) -> Option<Session> {
        if !super::memory::personal_id(id) {
            return None;
        }
        let watch = self.watch(id);
        {
            let mut state = watch.state.lock();
            state.sessions += 1;
            state.generation += 1;
        }
        Some(Session(watch))
    }

    pub fn idle(self: &Arc<Self>, id: &str) -> Option<Watch> {
        let mut watch = self.watch(id);
        {
            let state = watch.state.lock();
            if state.sessions != 0 {
                return None;
            }
            watch.generation = state.generation;
        }
        Some(watch)
    }
}

impl Watch {
    // Hold only through synchronous publication. Even a session already finished
    // since collection invalidates a draft.
    pub fn publication(&self) -> Option<impl Drop + '_> {
        let state: MutexGuard<'_, State> = self.state.lock();
        (state.sessions == 0 && state.generation == self.generation).then_some(state)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.0.state.lock().sessions -= 1;
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let mut entries = self.activity.0.lock();
        let (owners, _) = entries.get_mut(&self.id).unwrap();
        *owners -= 1;
        if *owners == 0 {
            entries.remove(&self.id);
        }
    }
}

#[test]
fn independent_roles_and_short_sessions() {
    let activity = Arc::new(Activity::default());
    let id = "a".repeat(32);
    let before = activity.idle(&id).unwrap();
    let roles = [0, 1, 2, 3].map(|_| activity.start(&id).unwrap());
    for role in roles {
        assert!(activity.idle(&id).is_none());
        assert!(activity.idle(&"b".repeat(32)).is_some());
        drop(role);
    }
    assert!(before.publication().is_none());
    assert!(activity.idle(&id).unwrap().publication().is_some());
    drop(before);
    assert!(activity.0.lock().is_empty());
}

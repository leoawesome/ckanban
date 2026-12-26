//! A board that is being deleted: nothing new starts on it, and what works there is asked to stop
//! (`tickets/profiles.rs` waits for it and then deletes).

use std::sync::Arc;

use super::board::{ActiveRun, RunLoop};

/// What a start on such a board says.
pub(super) const CLOSING: &str = "This board is being deleted, so nothing new starts on it";

impl RunLoop {
    /// Holds new work on the board. False: it is being deleted already.
    pub fn hold_board(&self, slug: &str) -> bool {
        // Under the choice lock: a start that is going on now is in the list of runs once this returns.
        let _g = self.decide.lock();
        self.closing.lock().insert(slug.to_string())
    }

    /// The board is gone, or stays after all: its Ready tickets may start again.
    pub fn release_board(&self, slug: &str) {
        self.closing.lock().remove(slug);
        self.dispatch(slug);
    }

    /// The board is being deleted.
    pub fn closing(&self, slug: &str) -> bool {
        self.closing.lock().contains(slug)
    }

    /// Asks the board's runs, visitors and side questions to stop. Doesn't wait for their end; asking again is fine.
    pub fn stop_board(&self, slug: &str) {
        let runs: Vec<Arc<ActiveRun>> = self.state.lock().runs.values().filter(|r| r.slug == slug).cloned().collect();
        for r in runs {
            // Its end doesn't wait for room on a full disk: the deletion may be what makes room.
            r.st.lock().deleting = true;
            self.stop_run(&r);
        }
        self.stop_guests(slug);
        let asks: Vec<_> = self.asks.lock().iter().filter(|(_, _, about)| about.as_ref().is_some_and(|(b, _)| b == slug)).map(|(h, _, _)| h.clone()).collect();
        for h in asks {
            h.stop();
        }
    }

    /// Runs of the board that are over but still write down their end.
    pub fn ending_on(&self, slug: &str) -> bool {
        self.state.lock().ending.iter().any(|s| s == slug)
    }
}

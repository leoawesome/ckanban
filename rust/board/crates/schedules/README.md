# ckanban-board-schedules

Schedules, one-time jobs and automations (`schedules/`).

Uses: runloop. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

# ckanban-board-helper

The helper (`helper/`: waits, messages, notifications, push).

Uses: runloop, schedules. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map and the rule for where new code goes are in [rust/board/README.md](../../README.md).

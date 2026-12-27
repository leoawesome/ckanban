# ckanban-board-huddles

Huddles (`huddles/`): rooms, helpers and their sessions, findings, closing, output copies, and meetings called from a
desk (`huddles/meeting.rs`: who can come, start with some or wait for all, progress, the merged list).

Uses: runloop. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

# ckanban-board-git

Version history (`git/`): copies of the folder, landing, pull requests, sweeps, undo of a run, setup detection. Also `huddles/copies.rs` and `huddles/workspace.rs` (a huddle helper's copy), which the copy sweep (`git/huddle_sweep.rs`) uses. The git routes, the same-files pass, the publisher and the start jobs need the tickets, so they are in `ckanban-board-data` under `git::`.

Uses: base. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

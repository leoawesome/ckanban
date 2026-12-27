# ckanban-board-sessions

Sessions and transcripts (`sessions/`: the session service, routes, chat search and index, the watcher, run-log chats) and the board extras (`extras/`: the plan meter, lessons, mockups, usage, the learner). The parsing half of `sessions/` is in `ckanban-board-base`.

Uses: data (and through it base, prompts, git). Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

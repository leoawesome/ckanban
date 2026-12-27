# ckanban-board-prompts

The board's prompts (`prompts/`: run, chat, planning, huddle and main-ticket prompts, the rules) and teammates (`team/`).

Uses: base. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

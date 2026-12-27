# ckanban-board-data

The board's data: the core and its services (`core.rs`), the board index (`index/`), tickets, their writes and routes (`tickets/`), families and plans (`families/`). Also the parts of other modules that these need: `git/` (routes, overlap, publish, the start jobs), `chat/commands.rs`, `runloop/` (ideas, the offer to save steps as a snippet in `snippet_offer.rs`, the Ask passes, the hand-off view). The ticket routes of the run loop and chat are reached through `tickets/upper_routes.rs` (traits the run loop fills in at start).

Uses: base, prompts, git. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

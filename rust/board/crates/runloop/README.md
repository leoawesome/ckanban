# ckanban-board-runloop

The run loop (`runloop/`), ticket chat and its extras (`chat/`) and quick chats (`quickchat/`): the code that changes most, near the top so a change rebuilds little.

Uses: sessions, browsers. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

# ckanban-board-base

The bottom of the board's crates: the interfaces between parts (`api.rs`, `bus.rs`, `events.rs`), board mode and the data folder lock, the AI provider layer and Claude (`provider/`; its own [README](src/provider/README.md); Codex, Gemini and Grok are in `crates/ais`, reached through the AI table `provider/registry.rs`), runs and their logs (`runs/`), the gate (`gate/`), and the small parts of other modules that these need: the chat-parsing half of `sessions/` (markers, text, cards, cache, chat_cache, settle, feed, js), `prompts/js.rs` with the `cat!` macro, `team/jsv.rs`, `index/text.rs`, `chat/sha256.rs` and `tickets/photos.rs` (attachment names and question-form photos, re-exported at `tickets::files`). The crates above re-export those at the same paths.

Uses: rust/core only. Everything else uses this crate, so a change here rebuilds the whole board: keep often-changed code out when it can live higher. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

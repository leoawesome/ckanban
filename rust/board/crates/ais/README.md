# ckanban-board-ais

The AIs other than Claude: Codex (`src/provider/codex/`), and Gemini and Grok (`src/provider/gemini/`,
`src/provider/grok/`), the two dialects of the shared ACP client (`src/provider/acp/`). How each one works is in the
provider layer's [README](../base/src/provider/README.md).

They sit above the base crate, so a change here rebuilds only this crate and the top one (`ckanban-board`), not every
board crate. The provider layer in base reaches them through its AI table (`provider/registry.rs`): `AIS` in
`src/lib.rs` is one row per AI (make its provider, its history reader, its text rules, find its program), and
`ckanban_board::provider::install_ais()` (first thing in `rust/src/main.rs`) hands it over. Its `provider` module is
base's with these four folders added, so `super::`/`crate::provider::` paths mean what they did in base.

Tests: each AI's unit tests next to its files, and `tests/all/codex_fake.rs`, `tests/all/acp_fake.rs` against the fakes in
`test/fixtures/`. Only the top crate depends on this one: a test that needs these AIs through the provider layer
(`history`, `Providers::new`) goes there and calls `install_ais()` first.

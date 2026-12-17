//! Every integration test of this crate in one test program (one link per change, not one per file). Each
//! module is one former `tests/<name>.rs`: `cargo test <name>::` runs one of them. Add new test files here as
//! modules, not as new `tests/*.rs` files; only a test that must run in its own process (it sets a process-wide
//! environment variable other tests read) stays a file of its own in `tests/`.

mod prompts;
mod team;
mod team_jobs;
mod team_memory;
mod team_store;
mod teammates;

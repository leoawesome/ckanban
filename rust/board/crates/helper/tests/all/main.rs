//! Every integration test of this crate in one test program (one link per change, not one per file). Each
//! module is one former `tests/<name>.rs`: `cargo test <name>::` runs one of them. Add new test files here as
//! modules, not as new `tests/*.rs` files; only a test that must run in its own process (it sets a process-wide
//! environment variable other tests read) stays a file of its own in `tests/`.

#[path = "../../../../tests/fixtures/update.rs"]
mod fixture_update;
mod gate;
mod helper;
mod helper_hidden_alerts;
mod helper_main_question;
mod helper_opened;
mod helper_reminders;
mod helper_runner;
mod helper_snooze;
mod helper_urgent_message;
mod launch_args;
mod helper_tracking;

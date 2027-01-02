# ckanban-board-helper

The helper (`helper/`: waits, messages, notifications, push).

Uses: runloop, schedules. Its `src/lib.rs` re-exports the lower crates' modules, so `crate::<module>::...` paths work as in every
board crate. The crate map, where new code goes and what most files do (a section per module) are in [rust/board/README.md](../../README.md).

`send_alerts.rs`: the alerts about messages that wait for the user's Send (`tickets::send_cards`), with Send and Edit on Android when `sendFromAlerts` is on and the alert shows the whole text, and "Sent to X" after a Send from an alert.

`reminders.rs`: the phone alert of a one-time reminder from the Chat page: no wait record and no Inbox message; the night hours hold it for the morning. Before sending, skip a matching delivery that is no longer open (skip_held_reminder in board_mode.rs).

`core.rs` `tap_chat`: whether a tap opens a teammate's chat at the question instead of the ticket (the hook `asks_in`, set in `rust/src/board_mode.rs`).

`channels.rs` `hide`: with `hidePhoneText` on, everything sent under Phone push loses its text before it is encrypted (also a device's own Send test, in `notify.rs`).

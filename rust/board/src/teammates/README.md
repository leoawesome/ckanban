# teammates

What a teammate does on the board: its jobs, where it is right now, and deleting it with a hand-over. The list itself,
its file and who sits at a desk are `crates/prompts/src/team/` and `crates/data/src/index/desk.rs`; this folder is in
the top crate because it needs runs, huddles, schedules and the helper together. Routes and answers: `contracts/api.md`
"Jobs", "Right now", "Deleting a teammate". Tests: `test/contract/teammates-delete.test.ts` (older teammates), `teammates-delete-shared.test.ts` (with a permanent ID).

- `mod.rs`: `Teammates`, the routes (`claims`, `answer`), and who does the alerts job now, told to the helper
  (`look_at_alerts`, every 15 s and after each change). Who may take alerts and Small jobs, and the reason when not, is
  `prompts/src/team/jobs.rs` (`job_refusal`, `job_off`); a refused saved pick stays saved and shows the reason.
- `jobs.rs`: the board's jobs and `PUT jobs`. Who does one and on what AI: `team/jobs.rs` (`Team::job_run`), which
  `extras::side_caller` asks before each background call. A new background call names its job in `SideCallInput::job`.
- `instructions.rs`: an AI reads, writes and takes back a teammate's instructions (`manage_teammate`), with the revision it read.
- `manage.rs`: what an AI may do with teammates (`manage_teammate`: list, rename, edit, hide, restore, delete, looks...), as named actions, never a free method or path.
- `now.rs`: places and counts, from memory only (`BoardList::seated`, `planning_desks`, the live runs, `Huddles::seats`,
  `activity::now`). Keep it so: `GET /teammates` asks it for every teammate.
- `handover.rs`: everything that needs somebody before a teammate goes. Shown by one route, asked again by the other.
- `ais.rs`: removing an AI for all boards, its Undo, taking a half-done one back at start, and adding one. Steps and order are
  at its top; the list of removed AIs and the guard around every provider are `crates/base/src/provider/in_use.rs`, which
  teammates run on an AI is `crates/prompts/src/team/on_ai.rs`. Tests: `test/contract/ais-*.test.ts`.
- `delete.rs`: the deletion, Undo, finishing at start, the 30 days.

Deleting writes its whole plan to `<data>/teammates-deleted/<id>.json` first, with each value before and after. Every
step only changes a value that still reads as before (or, for Undo, as after), so doing a step twice is harmless and
somebody's later change is never written over. After a stop, a deletion that hadn't made its last check (`applied:
false`) is taken back when the teammate was given something the record doesn't have. A new thing that names a teammate needs three lines: in the hand-over
(or the plan, `team/removal.rs`), in `carry_out`, in `take_back`.

# dreaming

Once a night an AI reads what is new on the boards that are switched on and improves what the teammates know. Two
reviewers check every change first, and each change has Undo. API: `contracts/api.md` "Dreaming"; files:
`contracts/data-files.md` (`dreaming/...`). Off until a board is switched on.

The AIs have no tools. The board prepares what they read, checks every answer in code and makes every change itself.

- `night.rs`: one night from start to end. `Dreaming::begin` is the only place that starts one (the clock in `start`, and Run now).
  Per board and part: read, finder, the board's checks, both reviewers at once, `journal.json`, changes, then the place.
  A due night starts although a restart waits, as long as other work holds that restart back; the restart then waits for the
  night too. It lets the restart go first (`restart_first`) when nothing else is active, when new work is held, or less than an
  hour before that (`NIGHT_ROOM_MS`), so it isn't cut off. `waiting` tells the page why a due night isn't running. A start
  that fails leaves the night due and the day as it was (`open_night` saves the day before the next time), so the clock tries again.
  The boards take turns, part by part, and a night reads at most `NIGHT_PARTS`; the rest is read the next night.
- `policy.rs`: the one table that says for each kind whether Dreaming changes it itself (with Undo) or makes a ticket. Today only a board's own memory is changed. Switch a kind over there and nowhere else; `CKANBAN_TEST_DREAM_ITSELF` does it for tests, so the code for the other kinds stays tested.
- `read.rs`: what is new in a board's records between two times. Answers of web pages, browsers and connections are never read; a message counts as the user's only when its line says so (`by`, written by its sender: `runloop/writer.rs`, `contracts/data-files.md`); one with no known writer never does. A bare "continue" is left out always. Lines from before that mark go by their form (`NOT_TYPED`, `not_theirs`) until they are older than the two weeks of `ways`: don't add new texts there. Pasted text never counts as the user's words, nor does a ticket that an automation or a remote agent wrote. A failed step of somebody's own program keeps only the kind of its error, and each kind of step is counted (worked, failed), so one that mostly works isn't called broken. About once a week per board, `ways` is a list of the last two weeks as facts about form (own words, links, pasted, attached) in a fixed size: habits that are thin on each day.
- Habits (`night.rs`, `due`): one seen 5 times on 4 days with nothing offered is put before the finder under OFFER NOW, three a night at most. `offered` lets nothing be offered for it a second time.
- `known.rs`: what the teammates know now, as the numbered list an answer points at. An answer can only change what is on it.
- `ask.rs`: the three prompts and what is made of the answers. What the reviewers check: `proof`, that the records show it and that it was meant for more than one case (one remark is enough only when its words go for later too; two tickets, a counted habit or a failure that came back always are); `help`, that it is clear, new, in the right place and, when the user has to decide, worth their time (no ticket for slightly other words or a small detail, least of all in a line Dreaming wrote, which both prompts mark). No habit or example from a real board belongs in a prompt. Each text stands between marks that are new for every prompt, and no prompt is longer than `PROMPT_MAX`: what doesn't fit goes into another call, or is counted in `nights/` (`notShown`). Keys are hidden right before a prompt is sent (`night.rs`, `ask`).
- `guard.rs`: what isn't changed without the user, checked in code. A line goes or changes only when neither it nor the lines it stands under may hold something back (ask, never, only, before, a limit); new words may not let something be sent, paid, deleted, pushed, installed or done without asking. New words that ask for more care pass. It reads only English: words in another language that are taken out or changed are a ticket, ones that are only added are left to the two reviewers. A line of a board's own memory has two exceptions (`Text`), neither for words about asking, sending, paying, deleting or a limit (`TOUCHES`): a harmless sentence that only looks like an exception ("ClickUp is no longer used") may come in, in the few forms `plain` names, and a line nobody but Dreaming ever wrote (`known.rs`, `dreamed`) may give way to what the user typed since; words like never and only go from it only when the sentence is about a browser, a window or a form of words (`kept`). When in doubt it is a ticket: add a form here only with a test of what must still be stopped. Also: no private names to all boards.
- `change.rs`: makes a change or its Backlog ticket (one for each thing and night, complete enough to do without asking); Undo and Redo. Right before it writes it notes in `doing.json` what it is about to do. After a stop the board finishes `journal.json` when it starts: with that note it goes on, without it words that are there already are somebody else's.
- `things.rs`: reads and writes the text of each kind of thing (file, teammate, snippet, squad, skill, schedule, automation, alert rule). Rules and facts go through `team::memory::change`.
- `project.rs`: whether colleagues share a project (what can't be told counts as shared; the board's own snapshots don't count), and changing one file on its own (one small commit when there is version history). Nothing is ever pushed: a project with an online copy gets a ticket.
- `store.rs`: the files. `routes.rs`: the web API. `mod.rs`: settings, a day as the page sees it.

To add a kind of thing: `known.rs` (list it), `things.rs` (read, write), the kinds in `ask.rs`, and `contracts/api.md`.

Tests: `cargo test -p ckanban-board --lib dreaming`, and whole nights with stand-in answers in `test/contract/dreaming.test.ts`
(`FAKE_SIDE_FILE` in `test/fixtures/fake-claude.ts`). `CKANBAN_TEST_DREAM_STOP` makes the board die at a named moment
(`test_stop` in the code); a new kind of change gets a case there.

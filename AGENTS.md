# ckanban

Local kanban web UI (Rust server, CLI and MCP server `ckanban-rs` in `rust/`, React + Vite UI in `web/` built with Bun) that runs tickets through headless `claude -p` sessions. Data lives in `~/.claude-kanban/`. Bun's own server was removed in the Rust port's P4; Bun only builds the web page and runs the tests.

## Where things live

Each folder has a short `README.md`; read it before changing code there. Unit tests sit next to the file they test.
- `rust/`: the server and CLI `ckanban-rs` (`dev`/`start` is the daemon launchd runs, `mcp` the stdio MCP server, every other `ckanban` command); a build from source serves the web page from `web/dist`, a release build (`scripts/build-bin.ts`) carries it inside the binary ([README](rust/README.md)).
- `rust/board/`: the board, runs and chat, the helper (waits, messages, notifications, push), schedules, huddles, browsers and devices, split into crates by folder (`rust/board/crates/<crate>/src/<module>/`, e.g. `crates/runloop/src/runloop/`); the README has the crate map and where new code goes ([README](rust/board/README.md)).
- `rust/core/`: usage, spend and the data folder, files read and written byte for byte as Bun did ([README](rust/core/README.md)).
- `rust/src/outside/`: MCP servers and sign-ins, passes, phone access, agents, bug reports; `rust/src/mcp/`: the MCP tools; `rust/src/cli/`: the commands.
- `src/cli.ts`: only hands every `ckanban` command to `rust/target/release/ckanban-rs`, so an old launchd file or MCP registration that runs `bun src/cli.ts` keeps working. The Bun server code is in version history: fca356b2 is the last commit before P4.
- `web/src/app/`: the UI shell, `App.tsx`, header, shortcuts and the global `styles.css` ([README](web/src/app/README.md)).
- `web/src/components/`: shared building blocks such as `Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `icons.tsx` ([README](web/src/components/README.md)).
- `web/src/hooks/`: hooks shared by several features, such as `usePhone.ts` ([README](web/src/hooks/README.md)).
- `web/src/lib/`: plain helpers and the API client `lib/api` ([README](web/src/lib/README.md)).
- `web/src/features/<feature>/`: one folder per UI feature (board, ticket, chat, huddle, schedules...), each with a README.
- `web/share.html`: the page of someone a ticket was shared with, an entry of its own beside `index.html` ([README](web/src/features/sharepage/README.md)).
- `macos/menubar/`: the menu bar app "ckanban status" (Swift, built by `scripts/build-menubar.sh`), which shows what every board's runs are doing from `GET /api/activity` ([README](macos/menubar/README.md)).
- `contracts/`: the written web API, data file and CLI contract ([README](contracts/README.md)).
- `test/contract/`: outside-in tests of that contract against the Rust binary; they start the daemon and never import from `src/` or `web/`. `test/contract/golden/` holds Bun's answers recorded before P4 for the tests that used to compare the two servers.
- `test/`: otherwise `plain-words.test.ts`, `npm-installer.test.ts` and the fixtures (`test/fixtures/`: the fake `claude` and friends).

## Users may not be technical

Many ckanban users don't know git. Their project may be a plain folder, a git repo with no commits, or a repo with no remote or `gh`.
- Never assume git, commits, an `origin` remote or `gh`. Every feature keeps a working path without them (runs edit the folder in place and list what changed; nothing ends `blocked` just because git or a remote is missing).
- Run prompts say the same, so every user's AI adapts (see `PLAIN_WORDS` and `land_rule` in `rust/board/crates/prompts/src/prompts/rules.rs`).
- Where users see it, use plain words: "version history", "copy of the folder", not "git", "worktree", "branch" or "commit".

<!-- TEMPORARY: direct-to-main workflow. Remove this whole section when Leo says so. -->
## Every UI change works on desktop and phone

The board is used on phones as much as on a Mac.
- During design planning, show every option in both phone and desktop layouts. Include a visible size switch or separate previews so the user can compare them without resizing the window.
- Every change in `web/` must work at phone width (about 390px, touch) and at a desktop width; the breakpoint is `PHONE_QUERY` (720px) in `web/src/hooks/usePhone.ts`.
- Before it lands, check it at both: take screenshots at about 390x844 and at a desktop size (e.g. 1280x800) of every screen you changed, and look at them. With a board browser, `browser_take_screenshot` takes both: `size: "phone"` (390x844 with touch), `"desktop"` or any width x height such as `"768x1024"`, and `dark: true` or `false`; don't build a frame or a script for it.
- If a phone screen has a text field, also look at it with the keyboard open: open the practice board with `size: "390x465"`.
- To look at a screen or try a change, start `bun run practice-board <mixed|feature|huddle|usage>` in the background: a safe trial board with sample tickets and stand-in AIs. It gets its own server, so a ticket that changes nothing in `rust/` needs no `cargo build`. It prints its address and removes everything when you stop it. Don't write your own script, and never start a trial server on a real project folder or `~/.claude-kanban`.
- Phone basics: tap targets at least 40-44px, 16px text in fields (no iPhone zoom), no sideways scroll, nothing hidden behind the keyboard. Dialogs use `Modal.tsx`, which already gives the phone sheet, keyboard fit and swipe to close; long settings windows follow the Automations window (list then detail on phone).

## Every UI change follows the design system

- Use the UI UX Pro Max skill (`ui-ux-pro-max`; in Claude `ui-ux-pro-max:ui-ux-pro-max`) and follow `design-system/kanban/MASTER.md`. Where `CLAUDE_PLUGIN_ROOT` isn't set (outside Claude), its search script is `scripts/search.py` beside the skill's `SKILL.md`.
- Build from existing components (`Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `.btn`, `.chip`…) and the tokens at the top of `web/src/app/styles.css`. A new colour, size, spacing, duration or layer needs a token in the system first (styles.css and MASTER.md); `bun run test` rejects raw colours and off-token spacing in `styles.css` and inline styles.
- Before landing, run the skill's pre-delivery checklist (`references/pro-rules.md`) and take phone and desktop screenshots in light and dark.
- Mockups too: start from a screenshot of the real screen, use the app's own colours, spacing and components, and look at the mockup at phone and desktop size before showing it.

## The daemon stays responsive on big boards

Real boards have thousands of tickets (most of them Done) and long chats, and the Mac is often busy (test suites, security software checking every file), where each file read is slow.
- Server code never reads every ticket, chat file or log in one go on a request path. Skip what hasn't changed (the ticket index keeps files by mtime and size, the session feed), and do the rest on the blocking pool (`spawn_blocking`) or a background task.
- No lock held across an `.await`, a directory walk, git or a transcript parse (`docs/rust-port-board-plan.md` section 8).
- The 10,000-ticket check is `bun run speedcheck` (on demand, no AI): run it when a change adds or changes a job that goes over every ticket, chat or log, or when the board feels slow.

## Development flow

Follow these project rules.
1. **Review once before release.** If the combined changes affect security, stored data or payments, ask one independent reviewer directly to check those risks before release. One reviewer is usually enough: a group, or a review per task, uses more of the plan. Other changes usually need no independent review; ask for one when the risk or difficulty is worth it.
2. **Test once.** Run only related server and UI tests by default, including standalone tickets and first feature landings. Reuse a pass on unchanged code. Never ask whether to run everything. Only run a full suite when explicitly requested.
   - **Bugs start with a failing test.** Never fix a bug without a failing test first: write a test that reproduces it, check it fails for the same reason the bug happens (not a typo or a missing import), then fix the code and show the same test passing.
   - **Whoever breaks a test fixes it.** A change that makes a test fail fixes the cause before it lands (or updates the test, if the behaviour was meant to change; never loosen a check just to pass). If a failing test looks unrelated, run its file alone once and check whether it also fails on `main`. If it isn't yours, look for an open ticket about it (`list_tickets` with `query`), else create one in Backlog naming the test and the ticket or commit that added it; then say so in your result and carry on. Don't re-run a whole suite to see if it goes away.
3. **Once a feature is live on `main`, follow-up fixes land themselves.** The main ticket puts a "## Land on main" section in the fix task; the task cherry-picks only its own commits onto an up-to-date `main` (the feature copy still holds pre-squash commits), lands them as below (one commit, push, restart) and still merges into the feature copy. No separate land task. Before the feature's first landing, tasks merge into the feature copy and the main ticket lands milestones.
4. **This project is public:** in samples, tests, AI texts, docs, pictures, branch names and pull requests use invented names and the practice board, never names, text, links or pictures from a real ticket.

## Temporary workflow: push straight to main (no PR)

Push straight to `main` without a pull request, user review or routine confirmation. This overrides board instructions to open a PR. Keep the review, checks and feature landing rules above.

Keep working while any step you can take remains, including on main tickets. Use Review only for a specific decision or action Leo must take. Say exactly what you need from him.

When all work is finished, call `move_ticket` with this ticket's ID and `status: "done"` wherever the board allows it.

- For plain Ready and scheduled work runs, request Done automatically and end with status `done`. The board applies the move only on that result.
- Tool tickets merge and report to their main ticket. The board closes them after its checks.

For changes that land on `main`, follow these steps.

1. **Check:** Run `bun run test` once at the end. It selects related UI and script tests, affected Rust packages and server contract tests. Shared or unknown areas get smoke checks. Also run `bunx tsc --noEmit` and, for web changes, `bun run build:web`.
   - While editing, use `cargo check -p <crate>` inside rust or `bunx tsc --noEmit`. After a failure, fix it and repeat only the failed checks.
   - **Quick build inside a ticket, server build only at landing:** don't run `scripts/build-rust.sh` or `cargo build --release` to test, take screenshots or refresh golden files; step 5 (Restart) makes the board's (light) build. A ticket that changes nothing in `rust/` needs no `cargo build`: `bun run practice-board` and `bun run test` get the server themselves. Otherwise use `cd rust && ~/.cargo/bin/cargo build` (shared with `cargo test`). A plain `bun test <file>` looks for the release binary, so point it at the quick one: `B=$PWD/rust/target/debug/ckanban-rs; CKANBAN_CONTRACT_DAEMON="[\"$B\",\"dev\"]" CKANBAN_CONTRACT_CLI="[\"$B\"]" bun test test/contract/<file>`.
   - **Never `sleep` to wait for a build or tests:** start it with `run_in_background`, do other useful work, and when there is none left, end your turn without the result line. The finish notice wakes you the moment it ends, also when it fails early.
2. **Land as one commit:** `git fetch origin`, rebase the ticket branch onto `origin/main`, resolve conflicts yourself (keep both sides' intent), squash the ticket's work into a single conventional commit (`feat: ...` / `fix: ...`), then `git push origin HEAD:main`. If the push is rejected because `main` moved, fetch, rebase, re-check and retry.
   - When a rebase brings in new changes, repeat the same related checks, including after resolving conflicts.
3. **Stop and report** (status `blocked`) only if conflicts or failures can't be resolved safely. Never force-push `main`.
4. **Sync the main checkout** (first entry of `git worktree list`): `git -C <main checkout> pull --ff-only`. If it has uncommitted changes or can't fast-forward, leave it as it is. If that blocks a build you need, set a timed `follow_up`; then check whether your change is already live or a restart is waiting, and only if not, and the folder is clean, sync, build and restart. Never include or remove someone else's edits, and don't ask the user about them.
5. **Restart:** `cd <main checkout> && bun run build:web && scripts/build-rust.sh && rust/target/release/ckanban-rs restart` (no `nohup`/`sleep` needed; the build must come first, launchd runs `rust/target/release/ckanban-rs dev`). `scripts/build-rust.sh` makes the light build (cargo profile `local` in `rust/Cargo.toml`: no link-time pass, incremental), signed and put at that same path; a one-line change rebuilds in under a minute. `scripts/build-rust.sh --full` gives the full release settings by hand; landings don't need it. The daemon restarts at the first moment no run is active on any board (this one included, so it happens after this run ends); new tickets keep starting meanwhile, and only if the board isn't quiet within 6 hours does it hold new work and restart within 2 minutes (runs cut off then carry on after the restart), so this is safe while other tickets run. Something left to do once the new version is live (a live check): set the `follow_up` tool with `waitsFor: {"restart": true}` and a time a few hours away as the latest moment, then end the run; the board wakes the ticket right after the restart, so never look every few minutes. Write in the note what to try live, and that you then fix what fails yourself and move the ticket to Done. End that run with status `done` and never ask Leo to restart, check or mark it done: a finished ticket that waits for the restart shows nowhere as needing Leo. It prints `Restarting` or `Restart waiting: N runs are active`; if it prints `Restarted.` the daemon couldn't be asked (too old or not answering) and was restarted at once. Prefer this to `restart --now`, which cuts off every active run, this one included; if you use it, say which runs were cut off.
6. **Result line:** `prUrl` is `null`; the summary includes the pushed commit SHA on `main` and whether the restart is pending, done or skipped (and why).
<!-- END TEMPORARY -->

- **User asks to install / set it up:** follow `docs/install-ai.md` exactly (uses the release binary; no need to build from source).
- **Developing:** see README → Development. Server build: `scripts/build-rust.sh`; UI build: `bun run build:web`; one test file: `bun test test/<file>`. Which checks to run, and when, is in Check above.
- **After changing code while the daemon runs from source:** `bun run build:web && scripts/build-rust.sh && rust/target/release/ckanban-rs restart`.
- **Way back to the Bun server:** check out fca356b2, the last commit before P4 (the Rust board with Bun as its satellite, and Bun's full server), then `bun install && bun run build:web && scripts/build-rust.sh`, then `scripts/rust-trial.sh board` (the Rust board, as on Leo's Mac before P4) or `scripts/rust-trial.sh off` (Bun alone). Details in `docs/rust-port.md`.
- **Releasing:** in `CHANGELOG.md`, rename `## Unreleased` to `## [X.Y.Z] - <date>` (first check it covers every user-facing `feat:`/`fix:` since the last tag: `git log vPREV..HEAD --oneline`; write plain user-facing lines, not commit subjects), add a fresh empty `## Unreleased` and the compare link at the bottom; bump `package.json` version; commit `chore: release vX.Y.Z`, push, then `git tag vX.Y.Z && git push origin vX.Y.Z`. GitHub Actions builds the Rust binaries (`bun scripts/build-bin.ts`: the web page built into `ckanban-rs` for arm64 and x64, with the full release settings, `opt-level = 3` and thin LTO; the only build that uses them, since `scripts/build-rust.sh` makes the light one), signs, notarizes and publishes the GitHub release and the `npx ckanban` installer on npm (if npm stages it, approve it on npmjs.com), using that CHANGELOG section as the release notes (the release fails early if the section is missing).
- **Changelog:** tickets don't edit `CHANGELOG.md` (parallel tickets would conflict); it is written at release time from the commits.
- `scripts/build-bin.ts` writes only to `dist/` and `rust/target/` (the page's file table is generated in `rust/target/` by `rust/build.rs`). Never commit a generated file.

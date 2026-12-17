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
- Every change in `web/` must work at phone width (about 390px, touch) and at a desktop width; the breakpoint is `PHONE_QUERY` (720px) in `web/src/hooks/usePhone.ts`.
- Before it lands, check it at both: take screenshots at about 390x844 and at a desktop size (e.g. 1280x800) of every screen you changed, and look at them.
- Phone basics: tap targets at least 40-44px, 16px text in fields (no iPhone zoom), no sideways scroll, nothing hidden behind the keyboard. Dialogs use `Modal.tsx`, which already gives the phone sheet, keyboard fit and swipe to close; long settings windows follow the Automations window (list then detail on phone).

## Every UI change follows the design system

- Use the UI UX Pro Max skill (`ui-ux-pro-max`; in Claude `ui-ux-pro-max:ui-ux-pro-max`) and follow `design-system/kanban/MASTER.md`. Where `CLAUDE_PLUGIN_ROOT` isn't set (outside Claude), its search script is `scripts/search.py` beside the skill's `SKILL.md`.
- Build from existing components (`Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `.btn`, `.chip`…) and the tokens at the top of `web/src/app/styles.css`. A new colour, size, spacing, duration or layer needs a token in the system first (styles.css and MASTER.md); `bun run test` rejects raw colours and off-token spacing in `styles.css` and inline styles.
- Before landing, run the skill's pre-delivery checklist (`references/pro-rules.md`) and take phone and desktop screenshots in light and dark.

## The daemon stays responsive on big boards

Real boards have thousands of tickets (most of them Done) and long chats, and the Mac is often busy (test suites, security software checking every file), where each file read is slow.
- Server code never reads every ticket, chat file or log in one go on a request path. Skip what hasn't changed (the ticket index keeps files by mtime and size, the session feed), and do the rest on the blocking pool (`spawn_blocking`) or a background task.
- No lock held across an `.await`, a directory walk, git or a transcript parse (`docs/rust-port-board-plan.md` section 8).
- The 10,000-ticket check is `bun run speedcheck` (on demand, no AI): run it when a change adds or changes a job that goes over every ticket, chat or log, or when the board feels slow.

## Development flow

The board's prompts tell every AI the same three rules; people follow them too.
1. **Review sized to the change and its risk.** A small change (a few lines in one area) gets one reviewer matched to its risk and no lead: `security` for a guard, sign-in or permission change, `reviewer` or `qa` for behaviour (a `Reviewer: security` line in the task's "## Review huddle" section). A feature-sized or risky change (stored data, payments, many areas) gets the `auto-review-important` squad. ⭐ tasks size their review the same way. Changes with no security, data or payments risk get no review huddle.
2. **Test once, at the right level.** The task that writes the code runs the related tests (`bun run test --related` here). A feature gets one full `bun run test` before it first lands. A later step on identical code (a land task, a re-check) reuses that pass (the test run skips code that already passed) and runs tests again only when newer `main` came in.
   - **Bugs start with a failing test.** Never fix a bug without a failing test first: write a test that reproduces it, check it fails for the same reason the bug happens (not a typo or a missing import), then fix the code and show the same test passing.
   - **Whoever breaks a test fixes it.** A change that makes a test fail fixes the cause before it lands (or updates the test, if the behaviour was meant to change; never loosen a check just to pass). If a failing test looks unrelated, run its file alone once and check whether it also fails on `main`. If it isn't yours, look for an open ticket about it (`list_tickets` with `query`), else create one in Backlog naming the test and the ticket or commit that added it; then say so in your result and carry on. Don't re-run a whole suite to see if it goes away.
3. **Once a feature is live on `main`, follow-up fixes land themselves.** The main ticket puts a "## Land on main" section in the fix task; the task cherry-picks only its own commits onto an up-to-date `main` (the feature copy still holds pre-squash commits), lands them as below (one commit, push, restart) and still merges into the feature copy. No separate land task. Before the feature's first landing, tasks merge into the feature copy and the main ticket lands milestones.

## Temporary workflow: push straight to main (no PR)

Only Leo uses this repo, so no review step for now. **This overrides the board's run instruction to push the branch and open a pull request: do NOT run `gh pr create`.** Land every ticket that changes files directly on `main`:

1. **Check:** run `bun run test --related` (only the tests this change can affect; it reuses an already built server when `rust/` is unchanged, otherwise makes one quick build that `cargo test` shares (a fresh copy's build starts from shared, already compiled libraries, so only our own crates compile), and prints which; for a `rust/` change it runs the contract tests of the changed area (the `RUST_AREAS` table in `scripts/test-plan.ts`, e.g. `rust/board/crates/runloop/src/quickchat/` runs `quickchat*`) plus a small smoke set, and every contract test when a changed Rust file is in no area (unmapped) or is shared code (crate top-level files like `lib.rs`, `api.rs`, `main.rs`, `Cargo.*`, `build.rs`, `rust/core/`); a changed contract test helper runs the test files that use it plus the smoke set (all of them for the start-up helper `daemon.ts`); it prints each changed server file or helper and the rule it matched; everything runs when shared setup changed), `bunx tsc --noEmit` (plus `bun run build:web` if `web/` changed), and `cd rust && ~/.cargo/bin/cargo test` if `rust/` changed. If anything fails, fix it and re-run until green.
   - **Check once, at the end:** each of these compiles the Rust server for minutes, so run them once, when the task's work is done, not after every edit. While editing Rust, check with `cd rust && ~/.cargo/bin/cargo check` (add `-p <crate>` to check one crate, e.g. `-p ckanban-board-runloop`); for TypeScript, `bunx tsc --noEmit`. If the end-of-task run fails, fix it and re-run only the part that failed where you can (`cargo test <name>`, `bun test test/contract/<file>`). The re-checks after a rebase (step 2) stay as they are.
   - **Quick build inside a ticket, server build only at landing:** don't run `scripts/build-rust.sh` or `cargo build --release` to test, take screenshots or refresh golden files; step 5 (Restart) makes the board's (light) build. Use `cd rust && ~/.cargo/bin/cargo build` (shared with `cargo test`). A plain `bun test <file>` looks for the release binary, so point it at the quick one: `B=$PWD/rust/target/debug/ckanban-rs; CKANBAN_CONTRACT_DAEMON="[\"$B\",\"dev\"]" CKANBAN_CONTRACT_CLI="[\"$B\"]" bun test test/contract/<file>`.
   - **Never `sleep` to wait for a build or tests:** start it with `run_in_background`, do other useful work, and when there is none left, end your turn. The finish notice wakes you the moment it ends, also when it fails early.
   - **Full run once per feature:** a task of a main ticket (feature) uses `--related` only. The main ticket runs the full `bun run test` once, before the feature first lands on `main` (on its copy brought up to date with `main`); if something fails, a task fixes it first. Later land steps on that same code reuse the pass. A follow-up fix after the feature is live runs `--related` and lands itself (Development flow, rule 3). A ticket with no main ticket runs the full `bun run test` at its own Check instead (it stops at once if this exact code already passed; don't add `--force`).
2. **Land as one commit:** `git fetch origin`, rebase the ticket branch onto `origin/main`, resolve conflicts yourself (keep both sides' intent), squash the ticket's work into a single conventional commit (`feat: ...` / `fix: ...`), then `git push origin HEAD:main`. If the push is rejected because `main` moved, fetch, rebase, re-check and retry.
   - **Re-check after a rebase that brought in new `main` commits:** a clean rebase (no conflicts) re-runs only `bun run test --related` (it now measures from the new `main`, so it runs the tests for this branch's changed files, which include any file the new `main` commits also touched, on top of what arrived), plus `bunx tsc --noEmit`, `bun run build:web` if `web/` changed and `cargo test` if `rust/` changed. A rebase with conflicts re-runs the full `bun run test`. A main ticket still makes its one full run per feature (step 1); a rebase after it follows the same rule.
3. **Stop and report** (status `blocked`) only if conflicts or failures can't be resolved safely. Never force-push `main`.
4. **Sync the main checkout** (first entry of `git worktree list`): `git -C <main checkout> pull --ff-only`. If it has uncommitted changes or can't fast-forward, skip the restart and say so in the result.
5. **Restart:** `cd <main checkout> && bun run build:web && scripts/build-rust.sh && rust/target/release/ckanban-rs restart` (no `nohup`/`sleep` needed; the build must come first, launchd runs `rust/target/release/ckanban-rs dev`). `scripts/build-rust.sh` makes the light build (cargo profile `local` in `rust/Cargo.toml`: no link-time pass, incremental), signed and put at that same path; a one-line change rebuilds in under a minute. `scripts/build-rust.sh --full` gives the full release settings by hand; landings don't need it. The daemon restarts at the first moment no run is active on any board (this one included, so it happens after this run ends); new tickets keep starting meanwhile, and only if the board isn't quiet within 6 hours does it hold new work and restart within 2 minutes (runs cut off then carry on after the restart), so this is safe while other tickets run. It prints `Restarting` or `Restart waiting: N runs are active`; if it prints `Restarted.` the daemon couldn't be asked (too old or not answering) and was restarted at once. Never use `restart --now` from a run; it cuts off the current run.
6. **Result line:** `prUrl` is `null`; the summary includes the pushed commit SHA on `main` and whether the restart is pending, done or skipped (and why).
<!-- END TEMPORARY -->

- **User asks to install / set it up:** follow `docs/install-ai.md` exactly (uses the release binary; no need to build from source).
- **Developing:** see README → Development. Server build: `scripts/build-rust.sh`; UI build: `bun run build:web`; one test file: `bun test test/<file>`. Which checks to run, and when, is in Check above.
- **After changing code while the daemon runs from source:** `bun run build:web && scripts/build-rust.sh && rust/target/release/ckanban-rs restart`.
- **Way back to the Bun server:** check out fca356b2, the last commit before P4 (the Rust board with Bun as its satellite, and Bun's full server), then `bun install && bun run build:web && scripts/build-rust.sh`, then `scripts/rust-trial.sh board` (the Rust board, as on Leo's Mac before P4) or `scripts/rust-trial.sh off` (Bun alone). Details in `docs/rust-port.md`.
- **Releasing:** in `CHANGELOG.md`, rename `## Unreleased` to `## [X.Y.Z] - <date>` (first check it covers every user-facing `feat:`/`fix:` since the last tag: `git log vPREV..HEAD --oneline`; write plain user-facing lines, not commit subjects), add a fresh empty `## Unreleased` and the compare link at the bottom; bump `package.json` version; commit `chore: release vX.Y.Z`, push, then `git tag vX.Y.Z && git push origin vX.Y.Z`. GitHub Actions builds the Rust binaries (`bun scripts/build-bin.ts`: the web page built into `ckanban-rs` for arm64 and x64, with the full release settings, `opt-level = 3` and thin LTO; the only build that uses them, since `scripts/build-rust.sh` makes the light one), signs, notarizes and publishes the GitHub release and the `npx ckanban` installer on npm (if npm stages it, approve it on npmjs.com), using that CHANGELOG section as the release notes (the release fails early if the section is missing).
- **Changelog:** tickets don't edit `CHANGELOG.md` (parallel tickets would conflict); it is written at release time from the commits.
- `scripts/build-bin.ts` writes only to `dist/` and `rust/target/` (the page's file table is generated in `rust/target/` by `rust/build.rs`). Never commit a generated file.

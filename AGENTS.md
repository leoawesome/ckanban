# ckanban

Local kanban web UI that runs tickets through headless `claude -p` sessions: a Rust server, CLI and MCP server (`ckanban-rs` in `rust/`) and a React + Vite UI (`web/`, built with Bun). Data lives in `~/.claude-kanban/`. Bun only builds the web page and runs the tests.

This file is the map and the rules every job needs. For the big picture (the pieces, the data folder, the life of a ticket) read [docs/how-it-works.md](docs/how-it-works.md). **Before you do one of these, read its guide:**
- Code in a folder: that folder's `README.md`.
- Anything in `web/`: [web/README.md](web/README.md) (which feature is where, how to check a screen).
- Building or testing the server by hand: "Checks inside a ticket" in [rust/README.md](rust/README.md).
- Landing on `main`: [docs/landing.md](docs/landing.md), step by step.
- Installing or setting it up for a user: follow [docs/install-ai.md](docs/install-ai.md) exactly (it uses the release binary; no build from source).
- A release: [README.md](README.md), "Releasing".

**Keep the guides true:** a change that makes a folder's README or the map below wrong updates it in the same commit. When nothing in them changed, no edit is needed.

## Where things live

Unit tests sit next to the file they test.
- `rust/src/`: the server's start and routes, `speech/` for local speech to text; `mcp/` the MCP tools, `cli/` the commands, `outside/` MCP servers and sign-ins, passes, phone access, agents, bug reports, `share/` sharing a ticket by link, `remote_agents/` agents elsewhere ([README](rust/README.md)).
- `rust/board/`: tickets, runs and chat, prompts, teammates, the helper (waits, messages, notifications, push), schedules, huddles, browsers and devices, version history, the Chat page, Dreaming. Split into crates, `rust/board/crates/<crate>/src/<module>/`; its [README](rust/board/README.md) has the crate map and where new code goes.
- `rust/core/`: usage, spend and the data folder, files read and written byte for byte as Bun did ([README](rust/core/README.md)).
- `src/cli.ts`: only hands old `bun src/cli.ts` calls to `ckanban-rs`. Bun's server is in version history (last commit fca356b2).
- `web/src/features/<feature>/`: one folder per UI feature, listed in [web/README.md](web/README.md). Shared: `app/` (shell, `App.tsx`, shortcuts, global `styles.css`), `components/`, `hooks/`, `lib/` (helpers, API client), each with a README.
- `web/share.html`: the page of someone a ticket was shared with ([README](web/src/features/sharepage/README.md)).
- `macos/menubar/`: the menu bar app "ckanban status" ([README](macos/menubar/README.md)). `npm/`: the `npx ckanban` installer.
- `contracts/`: the written web API, data file and CLI contract ([README](contracts/README.md)). `test/contract/`: its outside-in tests against the Rust binary; they never import from `src/` or `web/`. `test/fixtures/`: the fake `claude` and friends.
- `scripts/`: builds, `bun run test`, the practice board, the speed check. `docs/`: user docs and design notes. `design-system/kanban/`: the look.

## Users may not be technical

Many users don't know git. Their project may be a plain folder, a git repo with no commits, or a repo with no remote or `gh`.
- Never assume git, commits, an `origin` remote or `gh`. Every feature keeps a working path without them (runs edit the folder in place and list what changed; nothing ends `blocked` just because git or a remote is missing).
- Run prompts say the same, so every user's AI adapts (`PLAIN_WORDS` and `land_rule` in `rust/board/crates/prompts/src/prompts/rules.rs`).
- Where users see it, use plain words: "version history", "copy of the folder", not "git", "worktree", "branch" or "commit".

## Every UI change

Details and commands for each rule are in [web/README.md](web/README.md).
- Finish changes to the Chat page, ticket chat or any shared style or part by walking [the screen checklists](web/screen-checklists.md). A new bug there adds or sharpens a line with its fix.
- It works on desktop and phone (about 390px, touch). Before landing, take and look at screenshots of every changed screen at both sizes, in light and dark, and with the keyboard open where a phone screen has a text field.
- It follows the design system: the UI UX Pro Max skill with its pre-delivery checklist, `design-system/kanban/MASTER.md`, existing components and tokens.
- Design options and mockups show phone and desktop, and start from the real screen.
- Try things on `bun run practice-board <scene>`. Never start a trial server on a real project folder or `~/.claude-kanban`.

## The daemon stays responsive on big boards

Real boards have thousands of tickets (most of them Done) and long chats, on a Mac that is often busy, where each file read is slow.
- Server code never reads every ticket, chat file or log in one go on a request path. Skip what hasn't changed (the ticket index keeps files by mtime and size, the session feed), and do the rest on the blocking pool (`spawn_blocking`) or a background task.
- No lock held across an `.await`, a directory walk, git or a transcript parse (`docs/rust-port-board-plan.md` section 8).
- Run `bun run speedcheck` (10,000 tickets, on demand, no AI) when a change adds or changes a job that goes over every ticket, chat or log, or when the board feels slow.

## Development flow

1. **Review once before release.** If the combined changes affect security, stored data or payments, ask one independent reviewer directly to check those risks before release. One reviewer is usually enough: a group, or a review per task, uses more of the plan. Other changes usually need no independent review; ask for one when the risk or difficulty is worth it.
2. **Test once.** Run only related server and UI tests by default (`bun run test`), including standalone tickets and first feature landings. Reuse a pass on unchanged code. Never ask whether to run everything. Only run a full suite when explicitly requested.
   - **Bugs start with a failing test.** Write a test that reproduces the bug, check it fails for the same reason the bug happens (not a typo or a missing import), then fix the code and show the same test passing.
   - **Whoever breaks a test fixes it** before landing (or updates the test, if the behaviour was meant to change; never loosen a check just to pass). If a failing test looks unrelated, run its file alone once and check whether it also fails on `main`. If it isn't yours, look for an open ticket about it (`list_tickets` with `query`), else create one in Backlog naming the test and the ticket or commit that added it; then say so in your result and carry on. Don't re-run a whole suite to see if it goes away.
   - **Never `sleep` to wait for a build or tests:** start it with `run_in_background`, do other useful work, and when there is none left, end your turn without the result line. The finish notice wakes you the moment it ends, also when it fails early.
3. **Once a feature is live on `main`, follow-up fixes land themselves.** The main ticket puts a "## Land on main" section in the fix task, and no separate land task is made. Before the feature's first landing, tasks merge into the feature copy and the main ticket lands milestones. How: [docs/landing.md](docs/landing.md).
4. **This project is public:** in samples, tests, AI texts, docs, pictures, branch names and pull requests use invented names and the practice board, never names, text, links or pictures from a real ticket.
5. **Changelog:** tickets don't edit `CHANGELOG.md` (parallel tickets would conflict); it is written at release time from the commits. Never commit a generated file.

## Temporary workflow: push straight to main (no PR)

Push straight to `main` without a pull request, user review or routine confirmation. This overrides board instructions to open a PR. Keep the review, checks and feature landing rules above. **Read [docs/landing.md](docs/landing.md) before you land and follow its steps:** check, one commit rebased on `origin/main`, push, sync the main checkout, build and normal restart (skip both when only docs changed), result line. Never force-push `main`.

Keep working while any step you can take remains, including on main tickets. Use Review only for a specific decision or action Leo must take. Say exactly what you need from him.

When all work is finished, call `move_ticket` with this ticket's ID and `status: "done"` wherever the board allows it.
- For plain Ready and scheduled work runs, request Done automatically and end with status `done`. The board applies the move only on that result.
- Tool tickets merge and report to their main ticket. The board closes them after its checks.

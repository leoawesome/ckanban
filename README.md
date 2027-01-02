<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="ckanban logo">
</p>

<h1 align="center">ckanban</h1>

<p align="center"><b>Kanban for Claude Code, Codex, Gemini and Grok.</b> Choose a teammate and move a ticket to Ready. Follow the work on the card and review the changes when it finishes.</p>

<p align="center"><a href="https://ckanban.dev/"><b>Website</b></a> · <a href="docs/features.md">Features</a> · <a href="docs/faq.md">FAQ</a> · <a href="CHANGELOG.md">Changelog</a></p>

<p align="center">
  <a href="https://www.producthunt.com/products/ckanban?embed=true&amp;utm_source=badge-featured&amp;utm_medium=badge&amp;utm_campaign=badge-ckanban"><img src="https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1300227&amp;theme=light&amp;t=1793521731002" alt="ckanban on Product Hunt" width="250" height="54"></a>
  <a href="https://buymeacoffee.com/leoawesome"><img src="https://img.shields.io/badge/Buy%20me%20a%20coffee-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy me a coffee"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-dark.gif">
    <img src="docs/assets/board.gif" alt="The ckanban board in motion: the board with working cards and their avatars, a Planning ticket where Claude asks questions, a feature's Tasks tab and its chat with short task cards">
  </picture>
</p>

## What it does

- 🤖 **AI teammates.** Pick who works on each ticket. Pause to hand it over or mention another teammate with `@` for a second opinion.
- 💬 **Planning chat.** Your teammate interviews you with a clickable question form, draws HTML mockups for UI work and proposes a clear ticket that writes itself into the card (with *Undo*). *Start work* is one click.
- 🗺️ **Features and tasks.** Your teammate keeps related work in one session by default. It can split independent tasks when that saves significant time, when a review or live step requires it, or when you ask. Follow tasks in the *Tasks* tab and see their results in the same chat. Bigger work can hold sub-features with their own card, and schedules and automations can drop each run into a feature instead of a new card.
- 🗣️ **Huddles.** A team of teammates (reviewer, QA, researcher, UX critic, facilitator, ...) discuss one ticket in a shared room, tag each other and pin findings, with a budget you set. Ask for a huddle in chat or start one from the ticket.
- ⏰ **Follow-ups and scheduled jobs.** Your teammate comes back to a ticket by itself when work waits on someone ("check for a reply every morning"), and can start a ticket or run a command at a set time.
- 🤝 **Share a ticket.** Send a colleague a link to one ticket. They follow it live, and what they write reaches the AI after your *Send*.
- 🌙 **Dreaming.** Every night the board can learn from how you worked and suggest what to do next, with *Undo* on every change.
- 📱 **Phone access.** Read the recap, answer questions in the Inbox and get urgent alerts on your phone.
- 🌐 **Board browsers.** Choose which browsers a board can use, watch a task’s tab and open a window when you need to sign in.
- 💬 **Quick chats.** On a phone, open board search → All boards → Chat with a teammate. On a computer, tap their floating icon. Use *Make ticket* to review a draft before adding it to the board.
- 📎 **Files and tags.** Attach PDFs, Office, audio, text and code files, preview them in Outputs, tap a file name in the chat to open it. Tag tickets and filter the board by tag with the *Tags* chip.
- 💡 **Say it simpler.** Get any long reply again in simpler words. The board learns from your repeated corrections on its own, with *Undo* in *Memory → Clean-up and changes*.
- ✅ **Review with PR checks.** See the diff, comment on lines, watch the PR's checks on the card, track automatic retries, or **Merge & done**.
- 👥 **Team and Memory.** A page with your teammates and what each is doing now, and a page with everything they know, for every board or just one.
- ⌘ **`⌘K` everywhere.** Jump to any ticket on any board by title, description, chat message, result or PR number, or run any action.

All data lives in plain files under `~/.claude-kanban/`.

## Install (macOS and Linux)

Install and sign in to at least one command-line tool ([Claude Code](https://claude.com/claude-code), Codex, Gemini or Grok). `git` is optional: with it each ticket gets its own copy of the folder. For PRs, also install `gh` and run `gh auth login`.

```bash
curl -fsSL https://ckanban.dev/install | bash
```

This downloads one self-contained binary to `~/.local/bin/ckanban` (no Bun/Node needed), starts it as a background service that launches at login, and opens http://localhost:7777. It works on macOS (Apple Silicon or Intel) and on Linux (x64 or arm64, any distribution). On Linux the background service is a systemd user service; to keep the board running after you log out, run `loginctl enable-linger`. Without systemd (some containers), start the board yourself with `ckanban start` and keep that terminal open.

Or, if you have Node: `npx ckanban` does the same. After that, `npx ckanban` opens the board.

Or paste this into Claude Code (or any coding assistant with a terminal):

```text
Install ckanban for me by following
https://raw.githubusercontent.com/leoawesome/ckanban/main/docs/install-ai.md
```

Then open the board switcher (top left) → **New board…**, pick your project folder, and create a ticket.

## How it works

**Backlog → Planning → Ready → In Progress → Review → Done.** Park ideas in Backlog. In Planning, your teammate asks questions and shapes the ticket without changing files. Ready starts a run; In Progress shows the current step on the card. In Review you check the diff and the PR, chat to change it, and merge. When its PR is merged, the card moves to Done if your teammate said that finishes the whole job, and stays when something is still open.

What happens behind the board, step by step: [docs/how-it-works.md](docs/how-it-works.md).

## Screenshots

| | |
|---|---|
| **One chat per ticket**, like the terminal: steer it while it runs.<br><img src="docs/assets/screenshots/ticket-chat.webp" alt="A main ticket: Where we are on the left, the chat with short cards for finished tasks on the right"> | **Planning**: Claude interviews you before it starts.<br><img src="docs/assets/screenshots/planning.webp" alt="A Planning ticket: Claude asks two questions in a clickable form with a recommended option"> |
| **Tasks**: a main ticket's tasks run in order, unattended.<br><img src="docs/assets/screenshots/tasks.webp" alt="A main ticket's Tasks tab: 2 of 5 done, what runs now and next, and each task with its model, effort and status"> | **Huddles**: teammates discuss, pin findings and stay on budget.<br><img src="docs/assets/screenshots/huddle.webp" alt="The Huddle tab: a facilitator's ranked list in the feed, the brief, participants with cost and pinned findings"> |
| **Avatars**: pick an animal and a name for Claude.<br><img src="docs/assets/screenshots/avatars.webp" alt="The avatar editor: the list of bots, and Claude named Juno with its animal, tile colour and mood previews"> | **Schedules**: On, Paused and Finished, with a switch each.<br><img src="docs/assets/screenshots/schedules.webp" alt="The Schedules window: two schedules on, one paused, one finished"> |
| **Team**: teammates, their prompts and saved notes.<br><img src="docs/assets/screenshots/team.webp" alt="The Team panel beside the board: Claude and the built-in teammates with their avatars, and the coordinator's prompt"> | **`⌘K`** finds tickets by title, description, result or PR.<br><img src="docs/assets/screenshots/command-bar.webp" alt="The command bar matching 'checkout' in ticket titles and a description, with a tag filter action"> |

On a phone:

| Board | Chat | Tasks |
|---|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/phone-board-dark.webp"><img src="docs/assets/screenshots/phone-board.webp" width="260" alt="Phone Board tab: five column tabs with counts, In Progress open with three working cards"></picture> | <img src="docs/assets/screenshots/phone-chat.webp" width="260" alt="Phone chat screen: title with status in words, task cards and the message box"> | <img src="docs/assets/screenshots/phone-tasks.webp" width="260" alt="Phone Tasks tab: 2 of 5 done, now and next, and the task list"> |

## More features

Inbox of everything waiting on you, Changes tab with line comments, per-ticket folder setup (`.env` copy, install only when needed), auto-continue after a usage limit, one-click session recovery, schedules on a cron and one-time jobs, follow-up work on a finished ticket without leaving its chat, a brief of related past tickets for every run, prompt snippets, terminal and files panel, MCP connections, automations that turn new items from a service into tickets ([details](docs/automations.md)), shared devices, rewinding a ticket chat, pinned tickets at the top of a column, a Context ring that shows how full your teammate’s memory of a chat is, a key paste box so you never paste API keys into a chat, quick chat keys, a Schedules window with On, Paused and Finished, a Done column that loads 20 cards at a time, model and effort per teammate, boards with thousands of tickets that stay fast, ultracode with a live view of its helper agents, a note when a long chat has gone cold and what the next message costs, moving a ticket to another board, several PRs per ticket, a light or dark theme, branching a ticket, and keyboard shortcuts for nearly everything.

Every feature in detail: **[docs/features.md](docs/features.md)**. What changed in each release: **[CHANGELOG.md](CHANGELOG.md)**.

## Everyday commands

```bash
ckanban update      # get the latest release (the board also shows a banner when one is out)
ckanban restart     # restart the background service once nothing is running (--now: at once)
ckanban open        # open the board
ckanban remote on   # open the board from your phone over Tailscale (off / status too)
ckanban remote cloudflare setup --host board.yourname.com --email you@example.com   # or at your own address, with an email login (status / key / emails / off too)
ckanban uninstall   # stop and remove the service, turn off phone access, remove ckanban from Claude Code and Codex (your boards in ~/.claude-kanban stay)
```

`ckanban --help` lists every command, including `ckanban ticket ...` to work the board from a terminal.

It runs in the background and survives restarts ([details](docs/features.md#runs-in-the-background-survives-restarts)). Logs: `~/.claude-kanban/daemon.log`. If `ckanban` isn't found, add `export PATH="$HOME/.local/bin:$PATH"` to `~/.zshrc`.

## On your phone

With [Tailscale](https://tailscale.com/download) on your Mac and phone (same account, MagicDNS and HTTPS certificates on for the tailnet), run `ckanban remote on` or use **⋯ → Phone access**. You get `https://<your-mac>.<tailnet>.ts.net` and a QR code. Open the Inbox for waiting tickets and alerts. Add the board to the Home Screen and turn on **Notifications → This phone** to get alerts when a ticket needs you.

**No Tailscale on the phone?** Put the board at your own web address instead (**⋯ → Phone access → Your web address**, or `ckanban remote cloudflare`). You need a domain on Cloudflare, Cloudflare's free Zero Trust plan (it costs $0, but Cloudflare asks for a card on file) and a Cloudflare key, which the window helps you make on a pre-filled page. Type the address and the emails that may get in, press **Set up**, and the board does the rest, ticking off each step; Cloudflare then asks for an email code before anyone gets in. If the phone already has the Tailscale one on its Home Screen, remove that one, or alerts arrive twice. Details in the [FAQ](docs/faq.md).

## Use the board from Claude Code / Codex

```bash
ckanban mcp install    # register the MCP server with Claude Code and Codex
```

Then ask, for example, "Scan this repo for unfinished work and create a ticket on my board for each." Tools, CLI equivalents and rules for runs: [docs/features.md](docs/features.md#use-the-board-from-claude-code--codex).

Found a bug? **⋯ → Report a bug** in the header ([how it works](docs/features.md#reporting-bugs)).

## Security

Teammates can run commands and change files without asking. Claude runs use `--permission-mode bypassPermissions`. Only give the board work and folders you trust your teammates to handle.

The server binds to `127.0.0.1` only and rejects requests with a non-localhost `Host` or cross-site `Origin`, so other websites cannot drive it.

Phone access (`ckanban remote on`) uses `tailscale serve`, which reaches only devices on your tailnet (never Tailscale Funnel, never public). Serve points at a separate loopback port (the board port + 1) where every request is treated as coming from the tailnet: it must use the `*.ts.net` name and come from the Tailscale login that turned it on (the `Tailscale-User-Login` header `tailscale serve` sets). Phone access can only be turned on or off on the Mac; the board's *Phone access* button refuses board runs, but runs have full access to your Mac, so they could still run `ckanban remote on`. Even then, only your own Tailscale login gets in. `ckanban remote off` turns it off again.

Phone access at your own address (`ckanban remote cloudflare`) puts Cloudflare's email login in front: nobody reaches the Mac without a one-time code sent to an allowed email. Cloudflare's connector points only at a separate gate port (the board port + 2), which checks Cloudflare's signed login on every request (team, address, expiry, allowed email) and says no to everything when any of it is missing, so a broken setup locks everyone out rather than letting them in. The Cloudflare key stays in the board's data folder on this Mac (readable only by you) and is never shown or logged. It can only be set up or changed on the Mac, never by a board run through the window.

## FAQ

Short answers on what runs where, what leaves your Mac, phone access, cost and uninstalling: **[docs/faq.md](docs/faq.md)**.

- **Where does it listen?** On your computer, at http://localhost:7777. Phone access is off until you turn it on, and then only your own Tailscale devices, or people who pass Cloudflare's email login for an allowed email at your own address, can reach it.
- **What leaves my machine?** Your chosen AI tool sends prompts and project context to its provider. The board also checks for updates and plan usage. Connected services and commands your teammates run can send data too.
- **What does it cost?** ckanban is free and MIT licensed. Your AI provider’s usual charges and plan limits apply.

## Development

The server, CLI and MCP server are the Rust binary `ckanban-rs` (`rust/`, [rust/README.md](rust/README.md)); Bun only builds the web page and runs the tests. Requires Rust (rustup; the version is pinned in `rust-toolchain.toml`) and [Bun](https://bun.sh).

```bash
bun install && (cd web && bun install)
scripts/build-rust.sh  # build the server: rust/target/release/ckanban-rs (light build; --full for release settings)
bun run build:web      # build the UI into web/dist (the server serves it)
bun run test           # related server, UI and script tests
bun run test --full    # explicitly run all Bun tests
cd rust && ~/.cargo/bin/cargo test   # the Rust unit tests
bun run dev            # build the server, then API + UI on :7777 from source
cd web && bun run dev  # Vite dev server with /api proxy (view only: changes need :7777)
```

`bun run test` gets the Rust server for contract checks (`scripts/test-server.ts`): when `rust/` has no changes it reuses a server already built from that exact `rust/` (a shared cache in `~/.cache/ckanban-test-bin`, filled from release builds that `scripts/build-rust.sh` stamped), otherwise it makes one quick dev build that `cargo test` shares (in a copy with no build folder yet, the build folder starts as a copy-on-write clone of shared, already compiled libraries in `~/.cache/ckanban-test-build`, keyed by `Cargo.lock` and rustc and never holding our own crates, so only those compile; without APFS cloning it builds as before); CI and `CKANBAN_TEST_RELEASE=1` build the release binary instead. It prints which path it took. When the selected tests use the Chrome trial and Chrome and `web/node_modules` are available, it also builds the trial page before starting any test group or reuses a build with identical inputs across ticket copies (`test/fixtures/trial-page.ts`). If that build fails, the other tests still run. Direct trials and `bun test` can build the page themselves, with a 120 second build limit and a 130 second wait for another builder.

It runs test files side by side (`bun test --parallel` through `scripts/test.ts`: at most two suites run at once on one machine, a later one waits for a free slot, and two at once share the cores; `CKANBAN_TEST_SLOTS` and `CKANBAN_TEST_WORKERS` change that), slowest first using `test/timings.json`; refresh that file with `bun run test:timings` after adding or splitting slow test files. `bun test <path>` runs one file. `test/contract/` holds the outside-in tests of the server (checked against [contracts/](contracts/)); UI unit tests sit next to the code in `web/src/`. The code folders have a short `README.md`; `AGENTS.md` lists them under "Where things live", and [web/README.md](web/README.md) says which UI feature is in which folder.

`bun run test` and `bun run test --related` select tests for changes since the branch left main, including local edits. Set `CKANBAN_TEST_BASE` to compare against a specific commit. Rust changes run unit tests for changed packages and matching contract tests plus basic server checks. Shared setup and missing history get a small server and UI sample. This can miss issues in other areas. An explicit `bun run test --full` remembers a passing result for identical code. Add `--force` to repeat it.

Run from source as the daemon: `rust/target/release/ckanban-rs install`. Data layout and env overrides: [docs/features.md](docs/features.md#data-layout).

### Speed check (on demand)

`bun run speedcheck` checks how the board holds up on a big board, with no AI and nothing touching your real board. Run it when the board feels slow, to find why, and again to check a fix; it is never part of `bun run test`, CI or a release. It copies this checkout (uncommitted changes too) into `/tmp`, builds its web page (and this checkout's Rust server), fills a temp data folder with a 10,000-ticket board (long chats, huddles, jobs, old run logs), starts the Rust server on it on free ports with a fake `claude`, and drives headless Chrome at 1280x800 and 390x844: first load, Done column scroll and a fast-scroll crash check, a 6,250-entry chat, search, ⌘K, a drag and a 300-task feature. It prints each step's time against a limit, the daemon's `[lag]` freezes and any page crash, then deletes everything (also on Ctrl-C). It takes about 3 to 4 minutes and needs Google Chrome (or `CHROME_PATH`). Options: `--tickets 3000`, `--only desktop|phone`, `--keep` (keep the temp folder), `--shots` (a screenshot per step). Files: `scripts/speedcheck/`.

### Releasing

In [CHANGELOG.md](CHANGELOG.md), rename `## Unreleased` to `## [X.Y.Z] - <date>`. First check it covers every user-facing `feat:`/`fix:` since the last tag (`git log vPREV..HEAD --oneline`); write plain user-facing lines, not commit subjects. Add a fresh empty `## Unreleased` and the compare link at the bottom, bump `version` in `package.json`, commit `chore: release vX.Y.Z` and push, then:

```bash
git tag vX.Y.Z && git push origin vX.Y.Z
```

GitHub Actions takes the release notes from that CHANGELOG section, runs the tests, builds `ckanban-darwin-arm64` / `ckanban-darwin-x64` with `bun scripts/build-bin.ts vX.Y.Z` (the web page, then the Rust server for each Mac chip with the page built into the binary), signs and notarizes them, builds `ckanban-linux-x64` / `ckanban-linux-arm64` on Linux runners (`bun scripts/build-bin.ts vX.Y.Z --os linux --arch <chip>`, static musl binaries), and publishes a GitHub Release with all four, the Mac menu bar app when built (`ckanban-status.zip`), `SHA256SUMS` and the `npx ckanban` installer on npm (if npm stages it, approve it on npmjs.com). It stops early if CHANGELOG has no section for the version. Users get it with `ckanban update`. To try a release build locally: `bun scripts/build-bin.ts v0.0.0-test --arch arm64` writes `dist/ckanban-darwin-arm64`, which runs from any folder.

Design: `docs/superpowers/specs/2026-09-29-claude-kanban-design.md`.

---

<p align="center">
  ckanban is free and open source. If it saves you time, a coffee keeps it going ☕<br><br>
  <a href="https://buymeacoffee.com/leoawesome"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy me a coffee" height="50"></a>
</p>

Made by Leo. MIT License, see [LICENSE](LICENSE).

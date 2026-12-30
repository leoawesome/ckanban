# How ckanban works

**In short:** ckanban is one program on your computer. It keeps a kanban board in plain files, shows it as a web page,
and when a ticket moves to Ready it starts a command-line AI (Claude Code, Codex, Gemini or Grok) in your project
folder, reads what the AI does, and puts the result back on the card. Everything else (tasks, huddles, schedules,
alerts, phone access) is built on that loop.

This page is the overview. The detailed guides are linked at each step; [AGENTS.md](../AGENTS.md) is the map of the
code and the rules for changing it.

## The pieces

| Piece | What it is | Where |
|---|---|---|
| The server | One Rust program, `ckanban-rs`. It is the board, the web server, the `ckanban` command and the MCP server the AIs use to work the board. | `rust/` ([README](../rust/README.md)) |
| The web page | A React page that shows the board, the chats and every window. The server serves the built page; it is not inside the program. | `web/` ([README](../web/README.md)) |
| The data folder | Plain files: one folder per board, one folder per ticket. No database. | `~/.claude-kanban/` ([contracts/data-files.md](../contracts/data-files.md)) |
| The AIs | The command-line AIs the user already has and is signed in to. ckanban never talks to a model directly for a run; it starts the AI's own program. | installed by the user |
| Small extras | The menu bar app, the `npx ckanban` installer, the website. | `macos/menubar/`, `npm/`, `site/` |

Bun (a JavaScript tool) only builds the web page and runs the tests. The server used to be written for Bun and was
moved to Rust; many guides still say "checked against Bun" because the Rust answers were compared byte for byte
with the old server's (it is kept in version history at commit `fca356b2`).

## The data folder

```
~/.claude-kanban/
  config.json, teammates.json, ...   settings for the whole app
  daemon.log                          what the server did, and why it stopped
  profiles/<board>/
    profile.json                      the board: its project folder and settings
    learned-rules.md, memory-facts.json   what the teammates know (shared memory)
    tickets/<ticket id>/
      ticket.md                       the ticket: settings at the top (column, who works on it, ...) and the description
      comments.jsonl                  comments and notes, one per line
      activity.jsonl                  the run log: what the AI did, step by step
      outputs/                        files the AI made for the user (reports, pictures)
    schedules/, jobs/, chats/, ...    schedules, one-time jobs, quick chats
  teammate-boards/<board>/            the work folder of a teammate's own hidden board, for jobs that fit no other board
```

Every file's format is written down in [contracts/data-files.md](../contracts/data-files.md), and the server writes
them so that a change by hand, or by an older version, survives. The chat itself is the AI's own conversation file
(for Claude, under `~/.claude/projects/`); the board reads it and keeps a cache, so a ticket's chat is the same
conversation the AI keeps.

## The life of a ticket

1. **Backlog.** A ticket is just a `ticket.md` file. Nothing runs.
2. **Planning.** The server starts the AI with a planning prompt and no right to change files. The AI asks
   questions (clickable forms), may draw mockups, and proposes the final ticket text.
3. **Ready.** The server picks where the work happens. In a git project each ticket gets its own copy of the folder
   (a git worktree on its own branch), with `.env` files copied and dependencies installed only when needed. In a
   plain folder, the run edits the folder in place and the board lists what changed.
4. **In Progress.** The server starts the AI's program (for Claude, a headless `claude -p` session) with a prompt
   built from the ticket, the board's rules, the teammate's instructions, shared memory and a short brief of related
   past tickets. It reads the AI's output as it streams, writes it to the run log and shows the current step on the
   card. The user can type into the chat while it runs; the message is passed on to the AI.
5. **The result.** The AI ends with a `CKANBAN_RESULT` line: done, questions or blocked, with a summary and maybe a
   pull request. The server moves the card: questions and blocked go where the user sees them, done goes to Review.
6. **Review and Done.** The user reads the changes, comments, chats for more, and merges. A merged pull request
   moves the card to Done when the AI said that finishes the job.

While it runs, the AI can call the board through the MCP server (`ckanban-rs mcp`, about 100 tools): ask the user a
question form, set a note on its card, create tasks, schedule a job, set a follow-up, and so on. Each call carries a
pass that tells the server which run is calling, so a run can only do what runs are allowed to.

Where this is in the code: the run loop in `rust/board/crates/runloop/`, the prompts in
`rust/board/crates/prompts/`, the AIs in the `provider` module ([rust/board/README.md](../rust/board/README.md)).

## Bigger work: features, tasks and huddles

- A **main ticket** (a feature) can keep the work in one session, or split it into **tasks**. Tasks run on their own,
  in order or side by side, each in its own copy of the folder, and report back to the main ticket, which decides
  what happens next and keeps a status file. Code: `families/` in the data crate.
- A **huddle** puts several teammates (reviewer, QA, researcher...) in one room on one ticket, with a budget, and
  ends with one result. Code: `rust/board/crates/huddles/`.
- **Teammates** are saved settings: which AI, model and effort, a name and face, and instructions. Any ticket can be
  given to any teammate.

## Things that happen on their own

- **Schedules and jobs**: a schedule makes and runs a ticket on a timetable; a one-time job runs a ticket or a command
  once at a set time; an automation turns new items from another service into tickets. Code:
  `rust/board/crates/schedules/`.
- **Follow-ups**: a ticket can ask to be woken later, or when something happens (a restart, another ticket finishing,
  a pull request merged).
- **The helper** watches for what needs the user, groups it, and sends alerts to the Mac, a phone or a web address,
  with quiet hours and summaries. Code: `rust/board/crates/helper/`.
- **Usage limits**: when the AI's plan hits its limit, the run waits and carries on by itself when the limit resets.
- **Housekeeping**: an hourly sweep removes copies of finished tickets, old dependency and build folders, and
  compresses old run logs.

## Reaching the board

- **On the computer**: `http://localhost:7777`. The server only accepts requests meant for it (it checks where each
  request comes from), and some actions only the user's own browser may take.
- **On a phone**: through Tailscale, or through the user's own web address behind a Cloudflare login. Each has its own
  port and its own checks. Code: `rust/src/phone.rs`, `rust/src/cf_gate.rs`.
- **Sharing a ticket** with someone by link uses a separate port with its own short list of routes, so a new board
  route is never shared by accident. Code: `rust/src/share/`.
- **From a terminal or another AI**: the `ckanban` command and the MCP server talk to the same server over HTTP.

## Staying up

The server runs in the background (launchd on a Mac, a systemd user service on Linux) and starts at login. Only one
copy may run per data folder (`board.lock`). A restart waits until no run is active and the runs carry on afterwards. A
second small job, the watchdog, checks every minute and reloads the server if it stops answering. Details: "Life cycle"
in [rust/README.md](../rust/README.md).

The server is built for big boards (thousands of tickets, long chats): it keeps each ticket file parsed and only
reads files again when they change, and slow work runs in the background, never while a request waits.

## How it is checked

- **Contracts**: [contracts/](../contracts/README.md) writes down the web API, the data files and the command line.
  `test/contract/` (about 200 test files) starts the real server with a fake AI (`test/fixtures/`) and checks it
  against those contracts from the outside.
- **Unit tests** sit next to the code they test, in Rust and in the web page.
- `bun run test` picks only the tests related to what changed. `bun run practice-board` starts a safe trial board with
  sample tickets and stand-in AIs, for trying a screen without touching real data.

## Changing it

Read [AGENTS.md](../AGENTS.md) first: it is the map of the folders and the rules every change follows (it works on a
phone, it never assumes git, it stays fast on big boards, test once, land as one commit). Landing a change on `main`
and making it live: [docs/landing.md](landing.md). Installing for a user: [docs/install-ai.md](install-ai.md). What
each feature does for the user: [docs/features.md](features.md).

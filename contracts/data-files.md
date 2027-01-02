# Data files

Every file and folder the daemon keeps under its data folder, as of v0.18.1. Paths below are relative to the data
folder (`root`), which is `defaultRoot()` in `src/core/store.ts`: `$CKANBAN_HOME` if set, else `~/.claude-kanban`.
`Store` creates `root/profiles/` when it starts; every other file and folder is created on its first write.

## Speech to text

`speech/` (CACHE) is shared by all boards on this Mac. The daemon downloads `whisper-cli` (owner executable)
and `ggml-large-v3-turbo-q5_0.bin` to matching `.part` files, resumes unfinished downloads by byte offset and
renames each into place after checking its size and SHA-256. It checks installed files at startup and checks the
program again before each run.

Only the active recording has a file, `speech/recording-<random>.wav` (owner read/write). The daemon removes it
when the work ends or stops and clears leftover recordings on startup. Waiting recordings and the last ten minutes
of completed results live only in memory.

## Chat restarts

`restart-requests/<uuid>` is an empty file created exclusively when a verified owner submits a restart
command, before checking conditions. It prevents reuse across processes, including after a refusal.
There is no pending action on disk. `profiles/<slug>/tickets/<id>/restart-receipts.json` and
`profiles/<slug>/chats/<id>.restarts.json` keep the last 32 successful chat restart exchanges for display.
The accepting process hides its own confirmation so only a subsequent start shows it.

## Conventions

### Tiers

Each entry is marked with one of:

- **CORE**: user data. A port must read and write it byte-compatibly (same path, same format, same field names,
  same serialisation details listed here). Losing or reshaping it loses the user's work.
- **STATE**: the daemon's own memory between restarts. Keep the format so an upgrade or downgrade between the Bun and
  Rust daemons keeps working, but losing it only costs a little (a re-sent alert, a re-done scan).
- **CACHE**: can be deleted and rebuilt. A port may use another format or none, but it must not choke on (or
  delete) the existing file, since the Bun daemon may run again on the same folder.

### Write styles

- **atomic** (`atomicWrite` in `src/core/atomic.ts`): `mkdir -p` the parent, write `<file>.tmp-<8 base36 chars>`,
  `rename` it over `<file>`. On a failed write or rename the temp file is removed. No file mode is set (umask).
- **fixed-tmp**: write `<file>.tmp` (always the same name), then `rename`. Atomic, but two writers at once can collide.
- **plain**: `writeFileSync` straight over the file (not atomic).
- **append**: `appendFileSync` of one line ending in `\n` (one write call per line, no lock, no fsync).

### JSON serialisation

- "pretty" means `JSON.stringify(v, null, 2)`; "compact" means `JSON.stringify(v)`; "+nl" means a final `\n` is added.
- Key order is JavaScript insertion order (the order the code builds the object). A port that rewrites a file must
  keep the keys it doesn't know, and should keep the order. Exceptions, where the Bun daemon rebuilds the object on
  read and so drops unknown keys on its next save: `notify.json`, `remote.json`, `helper.json`, `avatars.json`,
  `devices.json` and each entry of the huddle preset and template files (all keys), and the top level of
  `push.json`, `automation-passes.json` and `waits.json`. A port may do the same there.
- Non-ASCII text is written as raw UTF-8 (no `\u` escapes, except what `JSON.stringify` always escapes).

### Outside edits

"Outside edits" says whether a change made to the file by another process (the user, a Claude run, a second daemon)
is noticed:

- **every read**: the file is read and parsed on every use.
- **mtime/size**: a cache keyed by the file's `mtimeMs` and `size` (and for folders, the folder's mtime); a changed
  file is read again on its next use or at the next background recheck.
- **once**: read once (at start or on first use) and then held in memory; the daemon's next save overwrites outside
  edits.

### Ids and times

| What | Format | Made by |
| --- | --- | --- |
| Ticket id | `t_<YYYYMMDD>_<4 base36>`, e.g. `t_20261115_qjnt`. The date is the **UTC** date of creation. Regex: `^t_\d{8}_[0-9a-z]{4}$` | `newTicketId()` in `src/core/util.ts` |
| Short id | 8 chars of `[0-9a-z]`, e.g. `k3x9a2bq` (comments, schedules, jobs, automations, quick chats, temp file suffixes) | `newId()` in `util.ts` |
| Huddle id | `h_` + short id, e.g. `h_4f2kq9zb`. Files are matched with `^h_[a-z0-9_]+\.json$` (case-insensitive) | `huddle.ts` |
| Board slug | `slugify(name)`: Unicode NFKD, lowercase, every run of chars outside `[a-z0-9]` becomes `-`, leading and trailing `-` trimmed, cut to 40 chars, trailing `-` trimmed again; empty result becomes `task`. A taken slug gets `-2`, `-3`, ... (`slugify(name) + "-" + i`) | `POST /api/profiles` in `src/api/server.ts` |
| Ticket branch | `ck/<ticket id>-<slugify(title)>` (40 chars max for the title part) | `board.ts` |
| Attachment name | `randomUUID()` without dashes + extension: `^[0-9a-f]{32}\.[a-z0-9]+$` | `attachments.ts` |
| Timestamps | ISO 8601 UTC with milliseconds, from `new Date().toISOString()`: `2026-11-15T08:01:02.345Z`. Some state files store epoch milliseconds instead; noted where so | `nowIso()` in `util.ts` |
| Local day keys | `YYYY-MM-DD` in the Mac's local time zone (spend ledgers, `autoContinued.day`) | `spend.ts` |

The id checks the Store applies before building a path: schedule, job and automation ids must match `^[a-z0-9]+$`;
huddle ids `^h_[a-z0-9_]+$` (case-insensitive). Ticket ids are not checked by the Store (the HTTP layer only uses ids
it listed).

## Layout at a glance

```
<root>/
  config.json                       CORE   (read only; never written by the daemon)
  ai-changes.jsonl                  CORE   (boards an AI deleted, with every title)
  restart-now.json                  CORE   (the last immediate restarts runs asked for)
  profiles/<slug>/
    profile.json                    CORE
    board-tools.json                CORE   (secrets)
    huddle-presets.json             CORE
    huddle-templates.json           CORE
    learned-rules.md                CORE   (what the teammates know: the rules)
    ai-changes.jsonl                CORE   (what quick chats changed: they have no ticket to note it on)
    memory-facts.json               CORE   (what the teammates know: the facts)
    huddle-notes/<role>.md          CORE   (older versions: one teammate's own lines; moved into the facts at start)
    memory-backup/<time>-<id>/      CORE   (the files as they were before their lines moved into the shared memory)
    run-logs-compressed.jsonl       CACHE
    run-times.json                  CACHE  (how long the last runs and features took)
    new-ticket-ids.json             STATE  (which new tickets the page made, by id)
    .key-backups/...                CORE   (secrets)
    tickets/<ticket id>/
      ticket.md                     CORE
      comments.jsonl                CORE
      activity.jsonl                CORE   (or activity.jsonl.gz once compressed)
      side-spend.jsonl              CORE
      guest-turns.jsonl             CORE   (chat guests' answers)
      guest-grok/                          (a Grok guest's own GROK_HOME; Grok writes it)
      run-undo.json                 CORE   (runs that can be undone: plain folders only)
      sent-ids.json                 STATE  (which of the user's messages went in, by id)
      simplified.json               CACHE
      context.json                  CACHE
      outputs/...                   CORE   (the run's deliverables; any files)
    chats/<id>/outputs/             CORE   (browser screenshots, removed when the chat is deleted)
    chats/<id>/talk.jsonl           CORE   (what teammates wrote to each other in an exchange)
    chats/<id>.json                 CORE   (quick chats)
    chats/<id>.activity.jsonl       CORE
    chats/<id>.side-spend.jsonl     CORE
    chats/<id>.sent-ids.json        STATE
    chats/<id>.simplified.json      CACHE
    chats/<id>.context.json         CACHE
    schedules/<id>.json             CORE
    schedules/<id>.history.jsonl    CORE
    jobs/<id>.json                  CORE
    loops/<id>.json                 CORE   (automations)
    loops/<id>.sh                   CORE
    loops/<id>.state.json           STATE
    huddles/<h_id>.json             CORE
    huddles/<h_id>.messages.jsonl   CORE
  attachments/<32 hex>.<ext>        CORE
  floating-ais.json                                                                               CORE
  board-order.json                                                                                CORE   (the boards in the user's own order)
  disk-access.json                                                                                CORE
  avatars.json  snippets.json  snippet-starters.json  snippet-declines.json  huddle-presets.json  huddle-templates.json  huddle-notes/<role>.md   CORE
  huddle-notes/set-aside/<YYYY-MM-DD>-<id>/                                                       CORE   (deleted teammates' lines, 30 days)
  teammates-deleted/<id>.json                                                                     CORE   (deletions, for Undo and for finishing one, 30 days)
  ais.json                                                                                        CORE   (the AIs the user removed)
  ais-removed/<id>.json                                                                           CORE   (removals of an AI, for Undo and for taking one back, 30 days)
  memory-facts.json  memory-backup/<time>/                                                        CORE   (facts for all boards; teammates' own lines as they were before they were shared)
  learned/pile.json  learned/changes.json                                                         CORE
  learned/opened.json                                                                             STATE  (how often each fact was opened)
  learned/scanned-at.json                                                                         CACHE
  dreaming/settings.json  dreaming/days/<YYYY-MM-DD>.json  dreaming/nights/<YYYY-MM-DD>-<n>.json    CORE   (the nightly run: settings, what each day did, both reviewers' answers)
  dreaming/habits.json  dreaming/offers.json                                                      CORE   (what the user keeps doing by hand; what was offered before)
  dreaming/suggest/<slug>.json                                                                      CORE   (Suggested work: what shows, what was offered and answered)
  dreaming/place/<slug>.json  dreaming/journal.json  dreaming/doing.json                         STATE  (where the records were read to; accepted work not all done yet)
  chat-page/<slug>/<bot>/reminders/<uuid>.json                                                  CORE   (one delivered reminder)
  chat-page/settings.json  chat-page/handed.json  chat-page/<slug>/<bot>/<YYYY-MM>.jsonl           CORE   (the Chat page: its switch, which chat handed out which ticket, the board's lines in the chats)
  chat-page/others.json                                                                           STATE  (what was told of waiting tickets no chat handed out)
  chat-page/seen.json                                                                             STATE  (up to when the user saw each chat)
  chat-page/questions.json  chat-page/<slug>/<bot>/closed-questions.ndjson                         CORE   (the teammates' own questions that wait for the user, and those that are settled)
  teammate-boards/<slug>/                                                                         CORE   (the files of work done on a teammate's own board)
  notify.json  push.json  remote.json  automation-passes.json  helper.json                        CORE (some secrets)
  cloudflare.json  cloudflare-key.json  cloudflare-visit.json                                     CORE (the key is a secret)
  cloudflare-tunnel.json  cloudflare-tunnel.token                                                 CORE (secret: the tunnel token)
  cloudflared.pid  cloudflared.log  bin/cloudflared                                               STATE (the connector)
  remote-agents.json  remote-agents/<id>.jsonl  remote-agents/<id>.1.jsonl                        CORE (key hashes, agents' logs)
  automation-passes.json.lock                                                                     STATE (empty lock file)
  connections-moved.json  connections-unshareable.json                                            STATE (the connection list)
  board.lock  rust-board  rust-board-status.json                                                  STATE (who owns the board)
  devices.json  browsers.json  board-browsers.json  browsers/<id>/                                CORE
  spend-days.json  helper-spend.jsonl  usage-windows.json                                       CORE (history)
  plan-windows.json                                                                               CORE (history, plan %)
  messages.json  waits.json  helper-state.json  claude-signin.json  claude-accounts.json            STATE
  held-reminders.json                                                                             STATE  (reminders whose phone alert waits for the morning)
  claude-accounts/<id>/  claude-accounts/usage-<id>.json                                          STATE (added Claude accounts), CACHE
  session-summaries.json  usage-last.json  mcp-seen.json  claude-ai-connectors.json  chat-index/<sessionId>.json
  claude-commands.json  model-versions.json  compact-sizes.json  claude-models.json  automation-bin/ckanban           CACHE
  ai-models-seen.json  ai-update-<id>.json                                                        STATE (which models are new)
  ai-update-<id>.log                                                                              scratch (the last update of an AI tool)
  last-update.json                                                                                STATE (last update)
  daemon.log(.1,.2)  debug/  share-tmp/  side-calls/  artifact-helper/  signin/
  automation-tests/  browsers-removed/  browser-files/                                            scratch
```

### Machine-readable path list

Every file path (relative to the data folder) the daemon may write, one pattern per line: `<name>` matches one path
segment, `*` part of one, `**` any number of segments. `test/contract/data-files.test.ts` fails when the daemon writes
a file that no line here matches, so a new file needs a line here (and a section below) first.

```paths
config.json                       # the user writes it; the daemon only reads it
profiles/<slug>/profile.json
profiles/<slug>/board-tools.json
profiles/<slug>/board-tools.json.bak-<date>   # a copy before its online tools moved into the connection list
profiles/<slug>/huddle-presets.json
profiles/<slug>/huddle-presets.json.bak-<date>   # a copy before the move to one list of teammates
profiles/<slug>/profile.json.bak-<date>          # the same
profiles/<slug>/huddle-templates.json
profiles/<slug>/learned-rules.md
profiles/<slug>/memory-facts.json
profiles/<slug>/huddle-notes/<role>.md
profiles/<slug>/memory-backup/**
profiles/<slug>/run-logs-compressed.jsonl
profiles/<slug>/run-times.json
profiles/<slug>/.key-backups/**
profiles/<slug>/new-ticket-ids.json
profiles/<slug>/tickets/<id>/ticket.md
profiles/<slug>/tickets/<id>/comments.jsonl
profiles/<slug>/tickets/<id>/activity.jsonl
profiles/<slug>/tickets/<id>/activity.jsonl.gz
profiles/<slug>/tickets/<id>/side-spend.jsonl
profiles/<slug>/tickets/<id>/run-undo.json
profiles/<slug>/tickets/<id>/sent-ids.json
profiles/<slug>/tickets/<id>/simplified.json
profiles/<slug>/tickets/<id>/context.json
profiles/<slug>/tickets/<id>/outputs/**
profiles/<slug>/chats/<id>/outputs/**
profiles/<slug>/chats/<id>/talk.jsonl
profiles/<slug>/chats/<id>.json
profiles/<slug>/chats/<id>.activity.jsonl
profiles/<slug>/chats/<id>.side-spend.jsonl
profiles/<slug>/chats/<id>.sent-ids.json
profiles/<slug>/chats/<id>.simplified.json
profiles/<slug>/chats/<id>.context.json
profiles/<slug>/schedules/<id>.json
profiles/<slug>/schedules/<id>.history.jsonl
profiles/<slug>/jobs/<id>.json
profiles/<slug>/loops/<id>.json
profiles/<slug>/loops/<id>.sh
profiles/<slug>/loops/<id>.state.json
profiles/<slug>/huddles/<id>.json
profiles/<slug>/huddles/<id>.messages.jsonl
attachments/<name>
avatars.json
floating-ais.json
board-order.json
disk-access.json
snippets.json
snippet-starters.json
snippet-declines.json
huddle-presets.json
huddle-presets.json.bak-<date>    # a copy before the move to one list of teammates
teammates.json
teammates.json.bak-<date>         # the same, when there was one
teammates-moved.json
.bots-pending-*/**              # unpublished upgrade after a hard stop
bots-v1/active/index.json
bots-v1/active/backup/**
bots-v1/active/<id>/soul.json
bots-v1/active/<id>/chat-page.json
bots-v1/active/<id>/memory.json
bots-v1/active/<id>/routines.lock
bots-v1/active/<id>/routine.lease
bots-v1/active/<id>/routines.json
bots-v1/active/<id>/look.json
bots-v1/active/<id>/look.lock
bots-v1/active/<id>/look.activity.jsonl
bots-v1/active/<id>/look.changes.jsonl
bots-v1/active/<id>/boards/<slug>/soul.json
bots-v1/active/<id>/boards/<slug>/memory.json
teammates-kept.json
huddle-templates.json
huddle-notes/<role>.md
huddle-notes/set-aside/**
teammates-deleted/<id>.json
ais.json
ais-removed/<id>.json
memory-facts.json
memory-backup/**
learned/pile.json
learned/changes.json
learned/changes.unreadable-<time>-<id>.json
learned/opened.json
learned/scanned-at.json
dreaming/settings.json
dreaming/days/<YYYY-MM-DD>.json
dreaming/nights/<YYYY-MM-DD>-<n>.json
dreaming/place/<slug>.json
dreaming/habits.json
dreaming/offers.json
dreaming/journal.json
dreaming/doing.json
dreaming/suggest/<slug>.json
teammate-boards/<slug>/              # the work folder of a teammate's own board; made again when gone
chat-page/settings.json
chat-page/handed.json
chat-page/others.json
chat-page/seen.json
chat-page/<slug>/<bot>/reminders/<uuid>.json
chat-page/<slug>/<bot>/<YYYY-MM>.jsonl
chat-page/questions.json
chat-page/<slug>/<bot>/closed-questions.ndjson
notify.json
push.json
remote.json
cloudflare.json
cloudflare-key.json
cloudflare-visit.json
cloudflare-tunnel.json
cloudflare-tunnel.token
cloudflared.pid
cloudflared.log
bin/cloudflared
remote-agents.json
remote-agents/<id>.jsonl
remote-agents/<id>.1.jsonl
shares.json
shares.unsaved.json
profiles/<slug>/tickets/<id>/share-messages.jsonl
automation-passes.json
automation-passes.json.lock
connections-moved.json
connections-unshareable.json
board.lock                        # empty; locked by the daemon that owns the board
rust-board                        # left from the Rust trial; nothing reads it since P4
rust-board-status.json            # only `ckanban-rs dev` writes it
rust-shadow.log                   # left from the Rust trial's shadow mode (gone since P4)
rust-shadow.json                  # left from the Rust trial's shadow mode (gone since P4)
helper.json
devices.json
browsers.json
board-browsers.json
browsers/**
spend-days.json
helper-spend.jsonl
usage-windows.json
plan-windows.json
messages.json
claude-signin.json
claude-signin-child.json
claude-accounts.json
claude-accounts/<id>/**              # an added Claude account's config folder: mostly links into the main one
claude-accounts/usage-<id>.json
waits.json
waits.json.corrupt-<ms>
held-reminders.json                # [{board, bot, job, text, uuid?}] (uuid of the delivered line when available), compact; made at the first one held in the night
helper-state.json
version-history-pending.json
session-summaries.json
chat-index/<file>                 # chat search: each session's messages ({format, v, msgs}); safe to delete
usage-last.json
mcp-seen.json
claude-ai-connectors.json
claude-commands.json
model-versions.json
compact-sizes.json
claude-models.json
ai-models-seen.json
ai-update-<id>.json
ai-update-<id>.log
last-update.json
automation-bin/ckanban
daemon.log
daemon.log.1
daemon.log.2
debug/<file>
share-tmp/<file>
side-calls/**
artifact-helper/**
signin/**
automation-tests/<file>
browsers-removed/**
browser-files/**
```

### Schemas and checks

`contracts/schemas/` has a JSON Schema for each saved JSON file below. `test/contract/data-files.test.ts` makes them
with a mix of actions (a ticket with a chat, comments, help and simplify answers, a feature status and a huddle; a
schedule run and paused; two jobs; an automation; a quick chat; presets, templates, notes, snippets, an avatar, an
attachment, a device, a board tool, a push device, notification, helper and phone access settings, a key; plan
usage), then checks every one against its schema and its write style (pretty or compact, final newline or not).

| Path | Schema | Made by the contract test |
| --- | --- | --- |
| `config.json` | `config.schema.json` | written by the test (the user's file) |
| `profiles/<slug>/profile.json` | `profile.schema.json` | yes |
| `profiles/<slug>/board-tools.json` | `board-tools.schema.json` | yes |
| `tickets/<id>/ticket.md` | `ticket.schema.json` (front matter plus `body`) | yes |
| `tickets/<id>/comments.jsonl` (per line) | `comment.schema.json` | yes |
| `tickets/<id>/activity.jsonl`, `chats/<id>.activity.jsonl` (per line) | `activity-entry.schema.json` | yes |
| `tickets/<id>/side-spend.jsonl`, `chats/<id>.side-spend.jsonl`, `helper-spend.jsonl` (per line) | `side-spend-entry.schema.json` | yes, except `helper-spend.jsonl` |
| `tickets/<id>/outputs/status.json` | `feature-status.schema.json` | yes |
| `chats/<id>.json` | `quick-chat.schema.json` | yes |
| `schedules/<id>.json` | `schedule.schema.json` | yes |
| `schedules/<id>.history.jsonl` (per line) | `schedule-history-entry.schema.json` | yes (created, fired, paused) |
| `jobs/<id>.json` | `job.schema.json` | yes (a ticket job and a command job that ran) |
| `loops/<id>.json`, `loops/<id>.state.json` | `loop.schema.json`, `loop-state.schema.json` | yes |
| `huddles/<h_id>.json`, `huddles/<h_id>.messages.jsonl` (per line) | `huddle.schema.json`, `huddle-message.schema.json` | yes |
| `huddle-presets.json`, `huddle-templates.json` (root and per board) | `huddle-presets.schema.json`, `huddle-templates.schema.json` | yes |
| `teammates.json`, `teammates-moved.json` | `teammates.schema.json`, `teammates-moved.schema.json` | yes (`teammates.test.ts`) |
| `teammates-kept.json` | `teammates-kept.schema.json` | yes (`teammates-edits.test.ts`) |
| `teammates-deleted/<id>.json` | `teammate-deleted.schema.json` | yes (`teammates-delete.test.ts`) |
| `ais.json`, `ais-removed/<id>.json` | `ais.schema.json`, `ai-removed.schema.json` | yes (`ais-remove.test.ts`) |
| `learned/pile.json` | `learned-pile.schema.json` | yes |
| `snippet-declines.json` | `snippet-declines.schema.json` | yes (`snippet-offer.test.ts`) |
| `sent-messages.jsonl` (per line), `always-ok.json` | `sent-message.schema.json`, `always-ok.schema.json` | yes (`send-cards.test.ts`) |
| `avatars.json`, `snippets.json`, `devices.json` | `avatars.schema.json`, `snippets.schema.json`, `devices.schema.json` | yes |
| `board-order.json` | `board-order.schema.json` | written whole by `PUT /api/profiles`; checked by `board-order.test.ts` |
| `disk-access.json` | `disk-access.schema.json` | written whole; checked by `disk-access.test.ts` |
| `floating-ais.json` | JSON object, pretty +nl: `{off: string[], order: string[], on?: string[]}`, the user's choice of floating chats, app wide: each `teammate:<ID>` in `order` floats only when in `on`. A never-listed teammate is off when `bots-v1/active/index.json` marks it `startsOff`, else it floats. Retain older software IDs and `off` choices for upgrade and rollback. Each list holds at most 200 distinct IDs. Damaged files are left untouched. Schema: `schemas/floating-ais.schema.json` | `ckanban_core::floating_ais::put` (`PUT /api/floating-ais`; atomic, one at a time) | every read |
| `notify.json`, `push.json`, `remote.json`, `automation-passes.json`, `helper.json` | `notify`, `push`, `remote`, `automation-passes`, `helper-settings` `.schema.json` | yes |
| `spend-days.json` | `spend-days.schema.json` | yes (a huddle agent's cost) |
| `usage-windows.json`, `usage-last.json` | `usage-windows.schema.json`, `usage-last.schema.json` | yes (a local fake of Anthropic) |
| `waits.json` | `waits.schema.json` | yes |
| `version-history-pending.json` | `version-history-pending.schema.json` | yes (`runs-git.test.ts`) |

Checked without a JSON Schema: the attachment's bytes and name, the automation's `.sh` script, the root
`huddle-notes/_all.md` and the board's `learned-rules.md` (exact Markdown layout).

Saved files with no schema or check yet, and why: `remote-agents.json` and `remote-agents/` (checked by `remote-agents.test.ts`), `run-undo.json` (checked by `run-undo.test.ts`), `sent-ids.json` (checked by `chat-sent-once.test.ts`), `new-ticket-ids.json` (checked by `ticket-made-once.test.ts`), `activity.jsonl.gz` (only for tickets Done for 30 days),
`learned/changes.json`, `learned/opened.json`, `memory-facts.json` and `memory-backup/` (checked by `memory.test.ts`),
`huddle-notes/set-aside/` (checked by the Rust test `team_memory.rs`: the lines come back with Undo),
`.key-backups/` (raw file copies written by the `ckanban mcp` process's `backup_file` tool, not by the daemon), `outputs/` files other than `status.json` (made by runs or the
board on events the test doesn't cause), `browsers.json`, `board-browsers.json` and `browsers/` (start Chrome),
`helper-spend.jsonl`, `messages.json` and `helper-state.json` (the helper's first check waits a minute and needs a
real Claude answer). Caches (`simplified.json`,
`context.json`, `session-summaries.json`, `mcp-seen.json` and the others in "Caches") have no schema: a port may
rebuild them in its own format; `usage-last.json` is the exception because the Bun daemon and the Rust front share
it.

Folders in `profiles/<slug>/` that are not listed (seen on real boards: `whatsapp/`, `rednote/`) are not written by
the daemon; Claude runs or the user put them there. A port must leave unknown files and folders alone.

## Core: config and boards

### `config.json`

- **Format:** JSON object. **Type:** `Config` (`src/core/types.ts`): `{ port: number, prPollMinutes: number,
  remotePort?: number, sharePort?: number }`. Nothing reads `prPollMinutes` today. Schema: `schemas/config.schema.json` (every key
  optional).
- **Writer:** none. The daemon and CLI only read it; the user creates it by hand.
- **Reader:** `Store.config()`. Missing or unparseable: the defaults `{ "port": 7777, "prPollMinutes": 5 }`. Present:
  the defaults with the file's keys merged over them.
- **Outside edits:** read at daemon start (`src/cli/daemon.ts`) and on every CLI call (`client.ts` port lookup); `CKANBAN_PORT`
  wins over `port`.
- **Tier:** CORE.

```json
{ "port": 7777, "prPollMinutes": 5, "remotePort": 7778 }
```

### `profiles/<slug>/profile.json`

- **Format:** JSON object, pretty +nl. **Type:** `Profile` (`types.ts`). Schema: `schemas/profile.schema.json`.
- **Writer:** `Store.saveProfile` (atomic). Called from `POST /api/profiles` and `PATCH /api/profiles/:slug`
  (`http.ts`), `worktree-setup.ts` (setup detection) and `board.ts` (base branch fix).
- **Created by** `POST /api/profiles` with, in this order: `name`, `slug`, `path`, `baseBranch` (detected; `""` for a
  folder without version history), `model` (always written, `null` when not given), `effort` and `ultracode` (only if
  given), `createdAt`, `workspace` (only if given), then setup detection may add `setupDetected`, `copyFiles`,
  `setupCommand`.
- **Reader:** `Store.getProfile` / `listProfiles`: **every read** (no cache). An unparseable file makes the board
  disappear from the list. `list_profiles` lists the boards of `board-order.json` first, in that order, then the rest
  by `createdAt` (string compare); the page then lists boards with `lessUsed: true` (set by `PUT /api/profiles` or
  `PATCH`) after the others, each group keeping that order.
- **A teammate's own board** has `ofTeammate`, the teammate's permanent id (`crates/prompts/src/team/own_board.rs`), the slug `teammate-<id>` and the folder `teammate-boards/<slug>/`. Every list of the
  user's boards leaves it out (`DataDir::user_boards`). An app version from before that mark shows it as a normal board and reads and writes it as one.
- **Delete:** `Store.deleteProfile` removes the whole `profiles/<slug>/` folder. A teammate's own board is never deleted.
- **Tier:** CORE.

```json
{
  "name": "My App",
  "slug": "my-app",
  "path": "/Users/sam/code/my-app",
  "baseBranch": "main",
  "model": null,
  "createdAt": "2026-11-15T08:00:00.000Z"
}
```

### `profiles/<slug>/ai-changes.jsonl`

- One compact JSON object per line, appended: `{ "at", "by", "what" }`, a change a quick chat made outside a ticket's own
  history (a deletion with its title, a board setting, a teammate, the memory). `by` reads "by the quick chat <id>". A
  ticket's run writes the same line as an `ai` comment on its own ticket instead (`TicketWriter::log_change`), but for a
  deletion that takes that ticket along: its line is here. Saved keys are left out, as in comments.
- `<data>/ai-changes.jsonl` has the same lines, with `board` (the caller's) and `deleted: [{ id, title }]` (every ticket),
  for a board an AI deleted: it outlasts the board. Also used when a board's own file can't be written.
- **Writer:** the daemon only; nothing reads it back. **Secrets:** no. **Tier:** CORE.

### `restart-now.json`

- JSON array, the last 20 immediate restarts a run or chat asked for: `{ "at" (ms), "pid", "owner" ("<board>/<id>"),
  "seat", "cutOff", "told"? }`. Read when a run starts (`told`: it was told that its restart is done) and when the same
  ticket or chat asks again within 10 minutes. **Writer:** the daemon only. **Secrets:** no. **Tier:** CORE.

### `profiles/<slug>/board-tools.json`

- **Format:** JSON object, pretty +nl: `{ "mcpServers": Record<name, ToolEntry> }` (`board-tools.ts`). An entry is
  `{ type: "stdio", command, args, env? }` or `{ type: "http" | "sse", url, headers? }` as the board's form writes
  it; an entry moved from the user's Claude Code config (`McpManager.moveToBoard`) is copied as it was, so it may
  have no `type` (readers take a `url` as http, else stdio) or other fields. Schema: `schemas/board-tools.schema.json`.
- **Writer:** `writeBoardTools` via `Store.saveBoardTools`: temp file with a random suffix, mode `0600` plus `chmod`,
  then rename.
- **Outside edits:** every read. **Secrets:** yes (headers, env values). **Tier:** CORE.
- **Moved once into the connection list:** at the first start with the connection list, each online server (`type:
  "http"`, or no type with a `url`) reached with fixed headers becomes a connected `kind: "key"` connection in
  `automation-passes.json` for this board only (`boards: [slug]`, every AI on, `movedFrom: "<slug>/<name>"`): an
  `Authorization: Bearer <key>` header (scheme in any case) becomes the key; other headers are kept in `headers` (no
  Bearer header: an empty key, the headers sent as they are). A copy of the file is kept first
  (`board-tools.json.bak-<YYYYMMDD>`). What stays here and keeps going to runs as before: servers with no headers (open,
  or signed in through Claude's own store), headers naming an environment variable (`${VAR}`), programs (`stdio`) and
  `sse` servers. `connections-moved.json` marks it done; a board file that doesn't parse gets no marker, so a later
  start moves it once fixed. Going back to an older daemon: the moved servers reach runs again only after the backup is
  copied back over `board-tools.json`.

```json
{ "mcpServers": { "sentry": { "type": "http", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer xxx" } } } }
```

### `profiles/<slug>/.key-backups/<hash12>-<safeName>/<YYYYMMDDTHHMMSSmmmZ>[-n]`

- Raw byte copies of a user's file (e.g. `.env`) taken before Claude changes it (`backupFile` in `file-backup.ts`,
  the `backup_file` MCP tool). `<hash12>` is the first 12 hex chars of sha256 of the real path.
- Folders `0700` (checked to be real folders, not links); files created exclusively (`wx`), mode `0600` plus `chmod`.
  Keeps the first copy plus the newest, 5 in all.
- **Secrets:** yes. **Tier:** CORE.

## Core: tickets

One folder per ticket: `profiles/<slug>/tickets/<ticket id>/`. The folder name is the ticket id. Deleting a ticket
removes the whole folder (`Store.deleteTicket`).

### `tickets/<id>/ticket.md`

- **Format:** Markdown with YAML front matter. The exact bytes are

  ```
  ---\n<YAML of every field except body>---\n<body>
  ```

  i.e. `"---\n" + YAML.stringify(meta) + "---\n" + body` (`serializeTicket` in `store.ts`). `YAML.stringify` always
  ends with `\n`, so the closing `---` is on its own line. The body follows the closing line with nothing added or
  trimmed (it may be empty, and it may or may not end in a newline).
- **YAML details** (the `yaml` npm package, v2.x, default options; a port must match these to stay byte-identical):
  - YAML 1.2 core schema. ISO times are written unquoted (`createdAt: 2026-11-15T08:00:00.000Z`) and read back as
    **strings**, not dates. A YAML 1.1 parser would turn them into timestamps: don't use one.
  - Strings that would read as something else are double-quoted (`num: "123"`, `empty: ""`); strings with `: ` or a
    leading special char are single-quoted (`title: 'Fix: login: "broken"'`); `yes`/`no`/`on` stay plain (they are
    strings in YAML 1.2).
  - Plain strings longer than 80 columns are folded onto indented continuation lines; multi-line strings use a
    `|-` (or `|`) block.
  - Lists are block style with two-space indent (`tags:\n  - ui`); empty lists and objects are `[]` and `{}`; `null`
    is `null`.
  - Key order is insertion order: new tickets follow the `createTicket` order below; `updateTicket` writes
    `{...current, ...patch}`, so new keys are appended at the end.
- **Parse:** `^---\n([\s\S]*?)\n---\n?([\s\S]*)$`; the front matter must be an object with `id`. A ticket that fails
  to parse is shown as a placeholder (`title` = id, `status: backlog`, `error: "corrupt ticket file: ..."`) and the
  file is left as is.
- **Load-time migration** (nothing written): an old `addOnOf` or `followUpOf` key is dropped and becomes `partOf`
  (unless set) and `madeFrom` (unless set) (`withoutAddOn`). The file changes on the ticket's next save.
  A truthy `tool` on a ticket with no parent (neither `parentId` nor `partOf` truthy) is dropped: a task let go from
  its plan before the release cleared the mark is a normal ticket. A real task always gets its parent in the same
  write as `tool`, so it keeps the mark. The file changes on the ticket's next save.
- **Startup migration: planned tickets retired** (written once, `board/retire-plans.ts`, run by the daemon after the
  tickets load, in slices). An old planner is a ticket with neither `main` nor `tool` that has at least one child by
  `parentId` with neither `main` nor `tool`. It gets `main: true`, or `tool: true, kind: group` when it has a
  `parentId` itself (a plan inside a plan). Each such child gets `tool: true` and `kind` (its own when set, else
  `explore` for titles starting Explore/Investigate/Research, `review` for Review, otherwise `build`); a child in
  Backlog whose planner's plan isn't `running`, `finishing`, `paused` or `stuck` also gets `waitsForStart: true`.
  Nothing else changes: every other field, unknown keys, `plan` state, `dependsOn`, chats and outputs stay, and so
  does `updatedAt`. An open planner gets one `ai` comment saying it became a main ticket. Main tickets, tool tickets
  and their families are never touched. Idempotent: a migrated board has no old planner, so later starts write
  nothing.
- **Type:** `Ticket` (`types.ts`). Schema: `schemas/ticket.schema.json` (the front matter fields plus `body`).
- **Writer:** `Store.createTicket`, `Store.updateTicket` (atomic). `updateTicket` re-reads and re-parses the file,
  merges the patch, sets `updatedAt` to now, sets `doneAt` when the status becomes `done` and clears `pinnedAt` then;
  a status change without an explicit `order` gets the column's entry order (top of the column, except Ready, which
  appends).
- **Created** with, in this order: `id, title, status, mode, order, sessionId: null, worktree: null, branch: null,
  prUrl: null, outcome: null, lastActivity: null, lastRunAt: null, runCount: 0, error: null, createdAt, updatedAt`,
  then only the optional fields that were given (`scheduleId, jobId, source, parentId, planKey, proposedAs, madeFrom,
  dependsOn, needs, tags, important, partOf, partOfVia, model, raisedBy, kind, effort, main, waitsForStart, tool,
  startFrom, chrome, browsers`; `chrome` and `browsers` only from a schedule's pick).
- **Retired fields:** `dontTouch` and `dontTouchCheck` (the removed "Don't touch" list) may still be in old ticket
  files; they are left as they are and ignored. `body` is not in the front matter.
- **Description sent:** `descriptionSent` (`"<session id>|<digest>"`) says which description the ticket's conversation last
  got. The run writes it when the AI starts on a prompt that holds the whole description: a first run or task run, a
  fresh session's prompt, a fresh chat's context, a Planning message, and a "sent back" prompt that brings a changed
  one. A ticket sent back in the same conversation with another digest gets the new description once. A rewind, its
  undo and a lost session set it to null; a summary of the conversation doesn't. Without a value for this conversation
  (older tickets, after a rewind or a hand-off) the next "sent back" says nothing and writes it, so a later change is told.
- **`plan.stuckAt`** (ISO time): since when the plan is stuck for this reason. Missing on plans that got stuck before 31 Dec 2026.
- **Ticket Resume** sets `plan.ticketOnly: true` on a stuck main plan. While the ticket is stopped or this flag is
  set, the stuck plan cannot dispatch children or clear its own reason. New user chat or explicit plan start or
  resume clears the flag. Paused plans keep their existing state without a flag.
- **A question in Done:** a ticket in Done whose run ends asking the user something (a main ticket's follow-up that ends
  `blocked` too) goes back to Review; a main ticket that asked gets the note "Moved back from Done: it asks you a
  question." A card the user moved or stopped during that run, a tracked main ticket and a run that ends well stay.
- **A main ticket's open question:** its run that asks leaves the plan `stuck` with the reason `there are questions for
  you`. Each task's result still wakes the main ticket then; the question stays open, and the wake says that the result
  is no answer. A question asked in the reply, without a form, is kept meanwhile in `askedInWords` (the end of that
  reply): a run that ends `done` without asking again still leaves the ticket at `needs_input`. The user's own message,
  a new question, a plan Resume or `close_question` sets it to null.
- **A question from before a check:** the same field on a ticket in Planning: when its follow-up wakes it and its last reply asked
  something that isn't answered, the question is kept there and the ticket stays with "New reply", whatever the check's reply says.
  The user turning Tracking only on lets it go too, also when that was done after the question and before the check.
- **Woken from Done:** `wokeFromDone: <iso>` on a main ticket that a schedule's or automation's task needing the user,
  its stuck plan, or another task's late problem (see api.md) moved from Done to Review. The board moves it back to Done and writes `wokeFromDone: null` once
  nothing waits on the user (see api.md, Schedules). Any status move through `updateTicket` (the user, a chat's own
  move) and the user writing in its chat set `wokeFromDone: null`, so it stays where it was put.
- **Held in Review by the user:** `userHeldReview: true` when the user moved the card into Review by hand (`updateTicket`
  by the user, never a run). While it is set and the card is in Review, a merged pull request doesn't move it to Done or wake its AI.
  The board writes `userHeldReview: null` when the card moves to Done, Backlog or Planning (by anyone) or a new pull
  request is linked; the card's own runs (Ready, In progress, back to Review) keep it.
- **After a merge:** `closeOnMerge: true|false|null` is the AI's answer from its last result line: does merging the linked
  pull requests finish the whole job? A new run or reply (not a local command such as `/compact`) and a newly linked pull
  request set it to `null`; so does, for a `true`, a linked pull request closed without being merged. `mergeSeen: {at, urls, wokeAt?}` is written when the board sees a linked pull request go from
  not merged to merged; `wokeAt` is set before the AI is woken for a missing answer, so it is woken once per merge, also
  across a restart. A ticket without `mergeSeen` (merged before this field existed) is neither closed nor woken. Done or a
  wake waits while the AI works or is about to, and while the card has: a pending or missed `followUp`, Tracking only, an
  open question, form or proposal, a blocked or failed run, an open huddle, open steps of its plan, or `userHeldReview`.
- **Package trim:** the board writes `setupPending: true` and `depsTrimmedAt: <iso>` on a Done ticket after removing
  the installed packages (`node_modules`, `.venv`, `__pycache__`...) from its kept copy of the folder
  (`rust/board/crates/git/src/git/trim.rs`); a successful setup run sets `setupPending: false` and `depsTrimmedAt: null`.
- **Feature copies** (`rust/board/crates/git/src/git/feature_clone.rs`, `folder_copy.rs`): a task (tool ticket) of a feature
  whose copy was made as an instant clone of its main ticket's folder gets `clonedFrom: <main ticket id>` (kept after
  the copy goes, so a resumed task is cloned again at the feature's latest commit). On a plain-folder board it also
  gets `folderClone: true` (its copy is a clone of the project folder whose work is copied back; cleared when the
  folder has a version history by the next run). A main ticket whose setup succeeded gets `setupLocks:
  { files: { <relative lockfile path>: { size, sha1 } } }`, the package lists (`package-lock.json`, `bun.lock`,
  `Cargo.lock`, `uv.lock`...) its folder had then; a task's copy whose package lists differ from it is setup pending.
  The board sets the main ticket's `setupPending: true` when a task's merge or copy back changes a package list.
- **PR status and auto-fix** (`rust/board/crates/git/src/git/pr.rs`): `pr` is the main PR's status from `gh` (`url, number,
  state, checks, failing, pending, mergeable, conflicts, mergeStateStatus, base, reviewDecision, comments, head,
  fetchedAt`); `head` is the PR's head commit (`headRefOid`, null in statuses written before it). `prAutoFix: { url,
  tries, sentHead, sentAt }` records sends of failing checks to the ticket's Claude: the PR poller sends them by itself
  when the PR is open, has failing checks and a known `head` other than `sentHead`, `tries` < 2 for that url (a record
  of another url counts as none) and neither the ticket runs nor anything below it in its family runs or waits to
  start; each such send adds 1 to `tries`. `POST .../pr/send-failures` ("Try again") sets `sentHead` and `sentAt`
  without adding to `tries`.
- **Outside edits:** **mtime/size**. `getTicket` stats the file on every call; board listings re-stat every ticket file
  in the background every 30 s (`TICKET_RECHECK_MS`) and re-read the folder when its mtime changes. Planning chats are
  given this file's path and may rewrite the body directly; that is expected.
- **Tier:** CORE.

```
---
id: t_20261115_a3uu
title: 'Fix: login: "broken" on #phone'
status: done
mode: interview
order: 1
sessionId: null
worktree: null
branch: null
prUrl: null
outcome: done
lastActivity: null
lastRunAt: null
runCount: 0
error: null
createdAt: 2026-11-15T07:50:46.825Z
updatedAt: 2026-11-15T07:50:46.837Z
tags:
  - ui
doneAt: 2026-11-15T07:50:46.837Z
---
## Goal
Fix it.
```

### `tickets/<id>/comments.jsonl`

- **Format:** JSONL, one compact `Comment` per line (`types.ts`): `{ id, author: "user" | "ai", text, at, from? }`.
  Schema: `schemas/comment.schema.json`. These are the ticket's result summaries (author `ai`), board notes ("Run
  failed: ..."), user comments and notes from other tickets' runs (`from` = that ticket's id).
- **Writer:** `Store.addComment` (append). Saved keys are masked in `text` before writing (`maskSaved`).
- **Reader:** whole file (`listComments`); bad lines are skipped. The "last summary" cache is keyed by mtime/size.
  A card's links (artifact URLs in `ai` comments) are rebuilt only after the daemon's own next comment write
  (`commentStamp`), so a line appended from outside shows there after that.
- **Tier:** CORE.

```json
{"id":"v2odddnh","author":"ai","text":"Done. Fixed the login.","at":"2026-11-15T07:50:46.838Z"}
```

### `tickets/<id>/share-messages.jsonl`

What people wrote on a shared ticket, and the user's messages to them, mode 0600. One compact line per change: the whole
`ShareMessage` (`api.md`, "Sharing a ticket") plus `requestId` (the page's own id for it: sent again, it gives the same
message), `batch` (the Send it goes out with, a UUID) and `saw` (what the AI said last and asked, and the run it worked in, when a message that goes by itself was checked: JSON `{run, ai, form, owner}` as text; `owner`: the user's newest words) and `again` (`{times, at}`: how often it was checked again because the AI or the user wrote something new, and when the last check began), none ever shown, and `check` (`{state, why?, decided?, wants?}`; only the user sees it; one still `checking` at start becomes `ask`; lines from before 30 Dec 2026 have no `decided`, `wants` or `again`); the last line of an `id` counts, its first
line gives its place. It stays when the share ends and goes with the ticket. Read through once, line by line, to learn
where each message is; after that a page at a time from its end.

### `tickets/<id>/activity.jsonl` (the run log)

- **Format:** JSONL, one compact `ActivityEntry` per line (`types.ts`): `{ run: number, at: ISO, event: object }`.
  Schema: `schemas/activity-entry.schema.json`.
  - `run` is the ticket's run number (1, 2, ...). A retried or restarted attempt continues the same number.
  - `event` is either the board's own marker `{ "type": "ckanban_run", "kind": "work" | "planning" | "chat" |
    "reply" | "follow-up" }`, written first for each run, or one event of `claude -p --output-format stream-json`
    exactly as Claude Code printed it (`system`, `assistant`, `user`, `result`, `control_*` and others). Partial
    `stream_event` deltas are not stored.
  - Two more board markers, written in the ticket's last run when the user rewinds a Claude chat (Claude cuts its
    own file in place and keeps the session id): `{ "type": "ckanban_rewind", "session_id", "uuid" }` (the chat was
    cut before the user message `uuid`: that message and the rest of that session up to this line are gone) and
    `{ "type": "ckanban_rewind_undo", "session_id" }` (Undo: the session's last cut is taken back). A chat read from
    the log once Claude's file is gone leaves out what was cut. Rewinds from before these markers can't be told from
    the log (its events carry no `parentUuid`), so their dropped messages still show there. Quick chats write them too.
  - `by`, only on a message (a `user` event without a tool result), is who wrote it, set by the sender when it is sent:
    `user` (typed in a text box of the board's page), `form` (answers to a form: picks, and what was typed into it),
    `button` (a button, a ready reply or a saved snippet), `board` (the board itself: "continue" after a usage limit, a
    restart, a hand-over, a follow-up, a status check, a run's instructions), `ticket` (another ticket's teammate), `ai`
    (a quick chat, a remote agent, a session outside the board), `automation`, or `unknown`: the sender didn't say.
    Only `user` and what was typed in a `form` are the user's words. `typed` holds only those words when a `user` message
    has others in it: comments on a page or on changes, a snippet with words around it, messages of the user sent
    together with the board's. The AI never sees either field. A line without `by` is from before 26 December 2026,
    or its message waited in a queue an older board wrote. A waiting message keeps the same two fields in `queued` (a
    quick chat: `pending`, `held`, `interrupted`, `accountBlock`). A huddle post has `source` instead.
- **Writer:** `Store.appendActivity` (append). Saved keys are masked in the line (`maskSavedJson`). If a compressed
  copy exists, it is decompressed back first (see below).
- **Reader:** paged from the end (`readJsonlPage`, about 512 KB per page); incomplete or bad lines are skipped. The
  digest (changed files, cost) reads only bytes appended since last time (memory only).
- **Size:** can reach tens of MB per ticket. Never read the whole file on the daemon's event loop.
- **Tier:** CORE (spend, the Usage tab and the run history come from it).

```json
{"run":1,"at":"2026-11-15T07:50:46.838Z","event":{"type":"ckanban_run","kind":"work"}}
{"run":1,"at":"2026-11-15T07:50:49.102Z","event":{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.042,"session_id":"9f1c2a7e-...","result":"Done."}}
```

### `tickets/<id>/activity.jsonl.gz`

- The same log, gzip-compressed (one gzip member, level 6) by `RunLogCompressor` (`run-log-compress.ts`), for tickets
  in Done for more than 30 days whose log is at least 8 KB and that aren't running. Off with
  `CKANBAN_NO_LOG_COMPRESS`.
- Written as `activity.jsonl.gz.tmp-<id>` (exclusive create, fsync), verified by decompressing and comparing size and
  sha256, given the original's atime/mtime, renamed to `.gz`, then the plain file is removed.
- Before any append, the `.gz` is decompressed back to `activity.jsonl` (temp + rename). If both exist, the plain
  file wins. A `.gz` that won't decompress is renamed `activity.jsonl.gz.unreadable-<id>`.
- **Tier:** CORE (a port must read both forms).

### `tickets/<id>/side-spend.jsonl`

- **Format:** JSONL, compact `{ at, kind, costUsd }` per line; `kind` is `simplify`, `learn`, `link`, `squad`,
  `guest` (a Claude chat guest's turn) or `share` (the check of a colleague's message); `help-recap` and `help-changes` are only on older lines (no longer written).
  Only calls that cost something are written.
- **Writer:** `addSideSpend` (`side-call.ts`, append). **Reader:** mtime/size cache. **Tier:** CORE (spend).

```json
{"at":"2026-11-15T09:05:00.000Z","kind":"simplify","costUsd":0.0031}
```

### `tickets/<id>/guest-turns.jsonl`

- **Format:** JSONL, compact `{ id, at, answer }` per line: a chat guest's answer (`id`: its turn in the ticket's
  `guestTurns`; `answer`: at most 6000 characters). The turn stubs and the guests' kept conversations are the ticket's
  `guestTurns` and `guests` front matter fields (`ticket.schema.json`).
- **Writer:** `runloop/guest.rs` (append under the board's ticket lock, in the same change as its stub; past 2 MB the
  file is rewritten with only the answers of turns `guestTurns` still lists). **Reader:** `GET .../guests` and the note
  to the ticket's AI read its last 1 MB. **Tier:** CORE (shown in chat).

```json
{"id":"g_mj8x2k1a3f9c2","at":"2026-12-16T14:15:02.000Z","answer":"I changed paging.ts so Next stops at the last page."}
```

### Left by older versions

Nothing writes, reads or deletes these any more; a ticket that has them keeps them as they are (`old-fields.test.ts`).

- `tickets/<id>/run-steps.json`: what the last 10 runs did. Its counts stay in the ticket's `runSteps`.
- `tickets/<id>/help.json`: answers of "Help me understand".
- The ticket's `shapeCheck`, `shape` and `shapeChecks` fields: the shape check (a rough version first).

### `tickets/<id>/sent-ids.json`, `chats/<id>.sent-ids.json`

`[{id, at, guestTurn?}]`, oldest first, compact: the `requestId` of each message the user's own page sent to this chat,
written once the message was accepted (`rust/board/crates/data/src/tickets/sent_ids.rs`; atomic, one write at a
time). `guestTurn` is the visit a message to a guest started. Ids and times only, never the words. Entries go after 7
days and beyond the newest 200 (under 25 KB). Read when such a message comes, never for a list of tickets. A missing or
damaged file holds no ids: messages go in as usual, the next one writes it anew, and only a Retry of a message from
before could go in twice. A quick chat's file goes with the chat, a ticket's with its folder.

### `new-ticket-ids.json` (in the board's folder)

`[{id, at, ticket}]`, oldest first, compact: the `requestId` of each ticket made in the page's New ticket and the ticket it
made, written once the ticket was saved. A copy of a ticket is in it too, and an automation as `{id, at, loop}`, when a card on the Chat
page made them (same code and limits as `sent-ids.json`: `tickets/sent_ids.rs`, atomic, one write
at a time, 7 days, the newest 200). Never the words. Read when the page makes a ticket or asks about an id. A deleted or
moved ticket's entry stays, so a repeat doesn't bring it back. Missing or damaged: tickets are made as usual, the next one
writes it anew, and only a repeat from before could make a second one.

### `tickets/<id>/simplified.json`

- **Format:** JSON object, pretty +nl, by message uuid: `{ text, version?: 2, source: <16 hex of sha256 of the
  reply>, at, costUsd, model, by? }` (`by`: `{name, label, face}`, the teammate that wrote it).
- **Writer:** `Simplifier` (re-read, merge, atomic). **Outside edits:** every read. **Tier:** CACHE (rebuilding costs
  money).

### `tickets/<id>/context.json`

- **Format:** compact JSON `{ sessionId, result: { report: ContextReport, checkedAt } }` (`context-usage.ts`).
- **Writer:** `ContextUsage.save`: `<file>.tmp-<randomUUID>` then rename; only if the folder exists.
  **Outside edits:** once. **Tier:** CACHE.

### `tickets/<id>/outputs/`

- The run's deliverables: any files and folders Claude (or the user) saves there. Listed newest first, at most 2000,
  skipping `node_modules`, `.git`, `.next`, `.nuxt`, `.turbo`, `.cache`, `.venv`, `venv`, `__pycache__`; symlinks
  are not followed.
- Files the daemon itself writes there:
  - `status.json` (feature status, `SavedStatus` in `feature.ts`): pretty JSON, **no** final newline, fixed-tmp
    (`status.json.tmp`). Written by `update_status` (`POST .../status`), status notes and their delivery
    (`board-features.ts`) and `landMilestone` (`board-main.ts`). Only `updatedAt` is always there; a section Claude
    clears is removed, not set to null. Schema: `schemas/feature-status.schema.json`. Every read. CORE. Only a missing
    file means "no status yet": one that is there but can't be read as a status (broken JSON, no `updatedAt`, a read
    error) is renamed to `status.json.bad-<ms>` before a fresh one is written, by Bun and the Rust board alike.
  - `status.md`: Markdown made from `status.json` (`# Where we are: <title>` + `##` sections), plain write (in place,
    not temp+rename, on both sides: a reader may catch it half written; it is rewritten from `status.json`), only when
    the text changed. CACHE.
  - `saved-changes.md`: `# <label>: <title>` + `- <shortsha> <subject>` lines (`board.ts`), plain write in place on
    both sides, like `status.md`. CACHE.
  - Known differences of the Rust board (board mode): text cut to a length (status notes, sections, result card
    summaries, landing messages) that would end inside an emoji drops the whole emoji, where Bun keeps half of it (a
    lone UTF-16 surrogate, shown as a broken character); when `git log` fails while the saved changes are read, the
    Rust board keeps the last list it had, where Bun shows none (`changes: null`) until the next read.
  - `mockups/<name>.html`: mockups from a planning reply (`mockups.ts`), plain write. CORE.
  - `huddles/<h_id>/proposal.md` and `huddles/<h_id>/summary.md` (`huddle.ts`), plain write; an older
    `huddle-summary.md` is still read. CORE.
  - `<handle>/`: a huddle participant's own outputs (`Store.huddleOutputsDir`).
  - `report.md`: written by tool tickets' runs (read by `main-ticket.ts` for result cards).
- **Tier:** CORE.

## Core: quick chats

`profiles/<slug>/chats/`. The chat id is a short id. Deleting a chat removes all five files.

### `chats/<id>.json`

- **Format:** JSON object, pretty +nl. **Type:** `QuickChat` (`src/chat/quickchat.ts`): `{ id, sessionId, title,
  titleState?, firstMessage, createdAt, updatedAt, started, ticketId, error, accountBlock?, ai?, teammate?, teammateAt?, teammateLabel?, conversationWith?, provider?, earlierSessions?, pending?, interrupted?, held?,
  frontDesk? (only on a chat an older version's Telegram front desk saved), rewindUndo?, keyCards?, connectCards? }`.
  `ai`: the AI the chat runs on (`codex`, `gemini`, `grok`; missing or `claude:<account id>`: Claude. The account in it is
  only from when each Claude account had its own face, and isn't used to pick one any more);
  `teammate`: the handle of the teammate it is with when that isn't an AI's own, with `teammateAt` (when it was picked,
  so a rename is followed) and `teammateLabel` (its plain name then); `conversationWith`: the teammate the current
  conversation is with. Archived sessions keep their own `conversationWith` when known. `accountSwaps` are the lines `{at, text}` about Claude carrying on with another account (the last 50).
  `provider`: the AI its current conversation is on (missing for Claude).
  `accountBlock.question` (home chats): the token of the user's question that goes on by itself when the limit is over.
  On the Chat page `accountBlock` also has `provider`, the AI that stopped the message (missing: from an older version; when
  the teammate runs on another AI by now, `until` holds nothing), and `press: true` when the reply found its AI signed out or not
  installed: then only the user's Try again sends the message and what waits behind it, as for every block with the code `account-signed-out`; `at` is when that was. Older versions ignore all three.
  `keyCards` and `connectCards` (by box entry uuid) are the key and Connect box answers,
  shaped like a ticket's (`{saved, self?, at}`, `{state, service, at}`; `state` is `connected`, `skipped` or `carried`, a
  box closed by a message the user sent while it was open), never on a chat with `frontDesk`. ckanban no longer has
  Telegram: such a chat still loads and shows, but refuses to run, to become a ticket or to show a box. The box's resume message waits in
  `pending` as a hidden board block (`<ckanban-context ... hidden="resume">`).
  Personal chats save queued `pending` items as `{face, prompt}` and `interrupted` as
  `{face, prompt?}` with the original permanent face. A teammate's chat has `worksAt: {board, home}` in it: where the reply worked (`home`: as its home board). An omitted interrupted prompt resumes a started reply.
  `held` stores unsent `{face, prompt}` items, with null face for old messages without a known recipient.
  Personal chats hold legacy strings for explicit resend. Fixed bot homes and rollback boards still read their old format.
  Older `pending` and `claimed` chats are left alone. New chats have `titleState: "opening"` until their first reply starts. The title uses only the opening message.
  Starting a fresh conversation retires a pending title, even after a failed or stopped reply. The daemon saves `"naming"`
  before requesting a short title once. Success sets `title` and `"generated"` together. A rename removes
  the state, and rewinding past the opener clears it and any generated name. Only manual names and fork
  titles set `renamed` in the view. Older chats with no state never request a title.
  Always set at creation: `id`, `sessionId` (a random UUID), `title` (or null), `firstMessage`, `createdAt`,
  `updatedAt`, `started: false`, `ticketId: null`, `error: null`. A fork (`QuickChats.fork`) starts with
  `firstMessage: null` and a made-up title, then copies the source's `firstMessage` and sets `started: true` once the
  copied transcript is there. The view's `renamed`, `running`, `activity` and `waiting` are never saved. Delete
  removes `<id>.json` and `<id>.activity.jsonl`. Schema: `schemas/quick-chat.schema.json`.
- **Writer:** `QuickChats.save` (atomic). **Outside edits:** `get` reads every call; the list is an mtime/size cache
  over files matching `^[a-z0-9]+\.json$`. **Tier:** CORE.

```json
{
  "id": "k3x9a2bq",
  "sessionId": "9f1c2a7e-3b1d-4c55-8a0e-2f6d1b7c9e10",
  "title": null,
  "firstMessage": "Why is the build red?",
  "createdAt": "2026-11-15T09:00:00.000Z",
  "updatedAt": "2026-11-15T09:01:10.000Z",
  "started": true,
  "ticketId": null,
  "error": null
}
```

### `chats/<id>.activity.jsonl`, `.side-spend.jsonl`, `.simplified.json`, `.context.json`

- Same formats as the ticket files of the same name. The chat's activity log holds all the run's events but the
  partial ones (`stream_event`), all with `run: 1`. Activity append errors are swallowed.
- **Tier:** CORE (activity, side-spend), CACHE (simplified, context).

The conversation text of a ticket or quick chat is **not** in the data folder: it is Claude Code's own session
transcript, `$CLAUDE_CONFIG_DIR/projects/<encoded cwd>/<sessionId>.jsonl` (default `~/.claude/projects/...`), found
by the ticket's `sessionId`. The daemon reads it, and writes it only to fork (`fork.ts`) or rewind (`rewind.ts`) a
chat.

## Core: schedules

`profiles/<slug>/schedules/`.

### `schedules/<id>.json`

- **Format:** JSON object, pretty +nl. **Type:** `Schedule` (`types.ts`). Schema: `schemas/schedule.schema.json`.
- **Writer:** `Store.saveSchedule` (atomic), from `Scheduler.create/update/...` (`scheduler.ts`).
- **Created** with, in this order: `id, name, title, cron, mode, body, enabled, skipIfRunning, tags, quiet, model,
  teammate?, provider?, effort?, partOf, browsers, createdAt, updatedAt, lastFiredAt: null, lastError: null, nextRunAt` (null when disabled). Older files may
  lack `tags`, `quiet`, `model`, `partOf`, `browsers` (the browser pick its tickets get, a ticket's `browsers` list, or null). `cron` has its whitespace collapsed to single spaces.
- **Runs on** (`teammate`, `provider`, `effort`): written only when set, and removed again when cleared, so a
  schedule that never set them keeps its bytes on every save and fire. `teammate` set: `provider`, `model`, `effort`
  are cleared. Old `account` values are ignored and dropped on the next save.
- **Reader:** `JsonDir` (`json-dir.ts`): files matching `^[a-z0-9]+\.json$`, parsed once and kept by mtime/size; the
  folder's mtime is checked on every list, and every file is re-stat'ed every 5 min (`JSON_DIR_RECHECK_MS`) in the
  background. `getSchedule` reads the file every call. An unparseable file is left out of the list.
- **Delete:** removes `<id>.json` and `<id>.history.jsonl`.
- **Tier:** CORE.

```json
{
  "id": "q8w3n2xk",
  "name": "Morning inbox",
  "title": "Inbox check {date}",
  "cron": "0 9 * * 1-5",
  "mode": "auto",
  "body": "Check my inbox and list what needs me.",
  "enabled": true,
  "skipIfRunning": true,
  "tags": ["inbox"],
  "quiet": false,
  "model": null,
  "partOf": null,
  "browsers": [{ "kind": "chrome", "id": "dev-work-1", "note": "posting" }],
  "createdAt": "2026-11-15T08:00:00.000Z",
  "updatedAt": "2026-11-15T08:00:00.000Z",
  "lastFiredAt": null,
  "lastError": null,
  "nextRunAt": "2026-11-16T09:00:00.000Z"
}
```

### `schedules/<id>.history.jsonl`

- **Format:** JSONL, compact `ScheduleHistoryEntry` per line (`types.ts`), a union by `kind`:
  - `{ at, kind: "fired", trigger: "schedule" | "missed" | "manual", ticketId, note?, by?: { ticketId } }`
  - `{ at, kind: "skipped", trigger, ticketId: string | null, by? }`
  - `{ at, kind: "error", trigger, message, by? }`
  - `{ at, kind: "quiet", ticketId, summary, costUsd }`
  - `{ at, kind: "edited", action: "created" | "updated" | "paused" | "resumed", fields: string[], by: "user" |
    { ticketId, board? }, previous?: { title?, body?, cron?, browsers? } }` (`browsers`: the old picks in words, e.g.
    `board browser biz, Chrome dev-1` or `none (the board's choice)`)
- The first line of a new schedule is `{"at":...,"kind":"edited","action":"created","fields":[],"by":"user"}`, or
  `"by":{"ticketId":"..."}` when a board run created it. `"by":{"ticketId":"dreaming"}` is a change by the nightly run
  (`contracts/api.md`, "Dreaming"), or its Undo; the page says "Dreaming".
- **Writer:** `Store.appendScheduleHistory` (append). **Reader:** paged from the end; the digest reads only appended
  bytes (memory only). Grows for years. **Tier:** CORE.

## Core: one-time jobs

### `profiles/<slug>/jobs/<id>.json`

- **Format:** JSON object, pretty +nl. **Type:** `Job` (`types.ts`).
- **Created** (`jobs.ts`) with `id, name, at, action, state: "scheduled", sourceTicketId, createdAt, updatedAt,
  firedAt: null, result: null`. `action` is `{ kind: "ticket", title, body, mode }` or `{ kind: "command", command,
  timeoutSec?, ifLate?: "skip" | "run" }` or `{ kind: "reminder", text, title, body }` (`title`, `body`: only for a version from before reminders), which also saves `chat: { bot, name }` (the chat on the Chat page
  it comes back to; its board is the job's own) and has `result: null` once told. `state`: `scheduled`, `running`, `done`, `failed`, `cancelled`, `skipped`.
  `ifLate` is only written when `"run"`. Once it fired: `firedAt` and `result`, `{ ticketId }` for a ticket job,
  `{ exitCode, durationMs, output, timedOut, message? }` for a command (output: the last 4 KB), `{ message }` when
  skipped, or cancelled because the user chose to when deleting its ticket ("cancelled because you chose to when
  deleting \"<title>\""). Deleting a ticket by itself never cancels its jobs. A job a ticket scheduled also saves
  `sourceTicketTitle` (that ticket's title then, written after `result`), so it can still say who scheduled it once the
  ticket is gone; a job without a source has no such key. It also saves `chainDepth` (after that): how many jobs led to it, itself included (1 when its ticket wasn't made by a job), so the 10-deep chain guard still counts a chain after a ticket in it was deleted. A change, cancel or run now from a board run adds
  `changedBy: { ticketId, action: "changed" | "cancelled" | "run now", at }`; the user's next change removes it.
- **Load-time migration:** an old `state: "missed"` reads as `skipped` with `result.message` "was due while the
  computer was off" (nothing written).
- **Writer:** `Store.saveJob` (atomic). **Reader:** `JsonDir` like schedules; jobs that are `scheduled` or `running`
  are re-stat'ed on every list, so an outside edit to them shows at once. Jobs are never deleted by the Store.
- **Tier:** CORE.

```json
{
  "id": "m4p0c7rt",
  "name": "Deploy check",
  "at": "2026-11-15T18:00:00.000Z",
  "action": { "kind": "command", "command": "./scripts/check.sh", "timeoutSec": 300 },
  "state": "scheduled",
  "sourceTicketId": null,
  "createdAt": "2026-11-15T08:00:00.000Z",
  "updatedAt": "2026-11-15T08:00:00.000Z",
  "firedAt": null,
  "result": null
}
```

## Core: automations (loops)

`profiles/<slug>/loops/`.

- `loops/<id>.json`: JSON object, pretty +nl, type `Loop` (`types.ts`): `{ version, id, name, enabled, service,
  passes, scriptHash, everyMinutes, column, autoStart, askClaude: { on, prompt }, instructions, allowedTools,
  createdAt, updatedAt, lastCheckedAt, lastFiredAt, lastError, lastFailure?: { at, error }, partOf? }`. Atomic (`Store.saveLoop`). `JsonDir`
  reader like schedules. A loop whose `version` is newer than the code knows is shown as unsupported and left alone.
  Files of an older version may lack fields (`passes` reads as `[]`). Schema: `schemas/loop.schema.json`. CORE.
- `loops/<id>.sh`: the check script, text, atomic (`Store.saveLoopScript`). It only runs while its sha256 equals the
  loop's `scriptHash`. CORE.
- `loops/<id>.state.json`: compact JSON +nl, type `LoopState`: `{ seen: string[], primed, failures, backoffUntil,
  lastFound, lastItems, threads?, checkFails?: { count, since, told }, ticketAlertAt? }`. Atomic. Read every call, merged over defaults. STATE, but `seen` must survive:
  it stops the same item making a second ticket.
- Delete removes all three files.

## Core: huddles

`profiles/<slug>/huddles/`.

- `huddles/<h_id>.json`: JSON object, pretty +nl, type `Huddle` (`types.ts`). Atomic (`Store.saveHuddle`).
  `JsonDir` reader; open huddles (`status` not `closed`) are re-stat'ed on every list. Participant `token` values are
  secrets (never sent to clients). An agent given the right to change files after its session started gets a new
  session; the old ids are kept in `pastSessionIds` (string array, absent until then) so its plan % still counts.
  Optional `huddleEffort` on each helper stores the effort requested for this huddle only.
  A helper's AI (`seat_ai.rs`): `savedAi {provider, model, effort, picked, from}` (what it joined with: the teammate's,
  or the gallery's AI for a one-off seat; older helpers lack it and read as their
  `provider`), `runsOn {provider, model, effort}` (its latest run), `provider` (its conversation's AI), `aiState` (null,
  or `{state: "fallback"|"waiting"|"paused", since, until, reason, from, to, told?}`), `aiAlerted`, `modelNoted`,
  `aiHeld` (the reason whose wait or pause note went out, until a run works), `aiBack` (the "can run again" note,
  posted once a run works), `galleryNew`; status `paused` while it waits or is paused. The huddle's `claudeCapped` is true once Claude reached
  `maxCostUsd` while helpers on another AI carried on.
  A meeting (`meeting.rs`): `waitUntil` while it waits for everyone (its helpers' `aiState` has `meeting: true`),
  `waitedUntil` once it started, `cancelledAt` when called off before that, `leftOut [{handle, name, restsTill, why}]`
  when it went ahead without some; `gone: true` on a participant whose teammate was deleted by the time it closed.
  Huddles of older versions may hold `twinOf`, `addedBy: "second-opinion"` and `heldSeen` on a participant: not read. CORE.
- `huddles/<h_id>.messages.jsonl`: append-only JSONL of `HuddleMessage` `{ id, seq, ts, from, text, mentions, kind,
  source?, handIn?, provider?, model? }` (`provider`/`model`: the AI and model a helper's run was on when it posted,
  from its `runsOn`); saved keys masked. Read incrementally from the last byte offset; a shorter file is read again
  in full; a missing `mentions` reads as `[]`. CORE.

## Core: personal bots on this Mac

Use `ckanban_board::team::bots::Store::new(root)` on a blocking worker. The root is the daemon's data folder.
Only trusted personal callers may edit the registry or see private pages. Derive the board from the authorized
request or job. Never accept a path, an arbitrary other board, a role or a handle as authority to read memory.
These files are local to one OS user. There is no new login, connection or external API.

### Look around

`routines.json` has `v` (2 since January 2027; a file without it reads as Off once) and `look`: `{enabled,mode,cadence,when,where,
instructions,since,slot}`. `since` is when Decide and do was last switched on. `look.json` holds `started` (the last 300 tickets
its rounds started or continued) and `seen` (when it last looked, with a print of the project's files). `look.activity.jsonl` gets one
line per update or standalone round. It stays with the teammate’s folder. A per-file memory index reads complete
lines once, then only appended bytes. Activity and recent show each board and ticket pair once with the latest
update, total cost and distinct actions in first-seen order. Other lines stand alone. Paging with `top` fixes the
end at the first page’s last complete line. Grouping never rewrites the file. `look.lock` guards
both. Under `routines.lock`, each set that changes settings appends to `look.changes.jsonl` in the teammate's folder.
Rows have ISO `at`, `by` (empty for the user), new `revision` and `fields` mapping each changed setting to
`{before,after}` with instructions in full. History stays with the teammate and is read newest first, 20 rows per page.
The round's schedule in the board's folder is `look<id>` with `lookAround` (the teammate) and `since`. A round's ticket has `lookRound:
{bot,since}`; a ticket it started or continued has `startedBy.look: {bot,since,round,how}`. These marks give nothing by themselves:
each use is checked against the settings. `over: true` in a mark: ended for good. `lookOut: true` on a task: it was put
under its main ticket later, so it has nothing from it. Only the server writes them.

### Startup and recovery

- On a new installation `moving::mark_new_folder` initializes an empty list before the first board can be created.
  An existing installation with boards or team settings upgrades to Codex and Claude once. A saved empty list
  stays empty. Changing a setting, signing in, starting a job or restarting cannot add a bot.
- After deletion recovery and a completed legacy teammate move, `Store::initialize` runs on the blocking pool.
  It streams the board directories and copies team settings and Markdown notes one file at a time to
  `.bots-pending-*/active/backup`. The root contains teammates.json, huddle-presets.json and huddle-notes when
  present. Board copies under profiles/<slug> use profile.json in place of teammates.json. Each scope.json
  contains the archived rows, settings and execution overrides. Copies include shared notes for recovery only.
  The original files and all assignments remain in place. No ticket, schedule, log or chat walk is needed.
- The upgrade imports the AI teammates (rows with `aiOf`) and the ones the user made: a row without `aiOf`,
  `gallery`, `addedBy` or `twinOf`, with instructions of its own and a name that isn't built in. Such a row brings
  its name, line, agent and instructions (as its soul.json) and also stays as a role. A row that names no AI gets the
  one it ran on, else its default teammate's. The same name on two scopes makes two teammates; the later one gets the
  board's name behind it. A bad row is skipped with a log line and never stops the start. When no board has an
  `aiOf` row or a default (0.22 and older) and one of them has tickets, schedules, jobs or loops, the teammate of the
  AI each board ran on is made. A default that was a role or is gone follows the default for all boards, else that
  AI's own teammate. A folder that has `bots-v1` is never touched. Old aliases and unmatched notes stay in the backup. A renamed AI follows aiOf. An existing custom name gets no AI's notes. A synthetic AI
  uses a free name. A board override stays on that board. A missing or unreadable source causes an error when
  required. The worker compares sources with the backup again before publication.
- The final directory rename to `bots-v1` publishes everything together. An interrupted attempt leaves at
  most an ignored private staging folder. Retry with initialize. Concurrent publishers keep the first complete
  directory. An existing incomplete or unsupported store fails closed. Repair that copy before retrying.
  Keep legacy writers quiescent at cutover. A legacy edit after the final comparison stays in the old files.
- `status()` returns the registry revision and enabled flag. For rollback before new work, call
  `enable(revision, false)`. This blocks new selections and preserves IDs, documents and legacy owner reads.
  Resume with the current revision and true. Never restore whole backups over newer work. Once IDs are in
  use retain the ID reader and pause new assignments during recovery. Older binaries cannot interpret an ID.

### Files and callers

- `bots-v1/active/index.json` holds version 1, revision, enabled, upgraded and the personal bot settings list.
  Each entry has a random 32-character lowercase hex id, optional original aiOf in origin, optional `from`
  {board, name} (the row the upgrade brought it from; no board means all boards), optional `startsOff` (true: it was made after the
  first teammate, so it doesn't float as a chat until the user turns it on; missing on older entries), and profile
  {name, label, does, agent}. Agent uses the existing provider, model and effort fields. Resolve
  availability and connections using the existing catalog at execution. Never replace a missing pin silently.
- Read `list(None)` to edit shared settings. Only an explicit `put(revision, None, profile, ais)`
  creates a bot after setup. Supply Some(id) to edit one. Names and agents can change. Use
  `list(Some(slug))` for choices and `Roster::select(id)` before assigning. Original board agent settings
  apply while using the original agent. The upgrade default maps coreAgent with coreOverride, otherwise
  defaultTeammate, global default or board AI. An archived or unknown explicit default gives no selection.
  Save new defaults and assignments by ID. Leave existing pins, sessions, prompts and execution snapshots intact.
- For pre-upgrade assignments use `owner(slug, name, teammateAt or createdAt, provider)`. It resolves archived
  rows including dated aliases and board precedence. Pass neither name nor provider only for inherited work.
  Report None as unresolved. Use `original_id` on a resolved row to find a migrated bot. A name the user
  gave a teammate resolves to the one brought from that board's row (`from`), never by name alone. Names of roles
  remain legacy only. A ticket with its own `teammatePrompt` keeps those words instead of the soul. Jobs and alerts keep their original settings. `roles(slug)` gives built-in, global and board
  prompts with labels, excluding AI rows. Keep each role within its huddle session.
- The private home is `active/<id>/`. soul.json holds {revision, text}: the instructions only this
  teammate gets, also under boards/<slug>/ for one board. Use `get` and `update` with Page::Soul or BoardSoul.
  chat-page.json (Page::ChatPage) holds what the user told it to keep for the Chat page; only that page's turns get it.
  Each also holds `previous`, `at`, `kind` (edit, forget, undo) and, for a change by an AI, `by` (which one).
  A missing page starts at revision zero. memory.json beside it (until Dec 2026) is moved into the shared
  facts at start and copied to `memory-backup/`. Never fall back to a name. Registry and page writes check revisions separately, prepare a private
  temporary file, then check the old file identity under its lock and rename. First writes use exclusive
  publication. On conflict reload before applying an edit. Do not write these files in place.

## Core: board knowledge (global and per board)

| Path | Format | Writer | Outside edits |
| --- | --- | --- | --- |
| `huddle-presets.json`, `profiles/<slug>/huddle-presets.json` | JSON array, pretty +nl, of the user's teammates `{ name, prompt, provider, model, effort, providerPicked, gallery, mode, workspace, lead, canEdit, addedBy, addedAt }` (`team/presets.rs`; plus `updatedAt`, and `galleryPrompt` while the prompt is its gallery entry's word for word, see the schema): `provider` the teammate's AI (`claude`, `codex`, `gemini`, `grok`; null only for `main` and older entries), `model` and `effort` in that AI's own names (null: its default; a save checks both against what the AI lists), `providerPicked` true when the user picked the AI by hand, `gallery` the built-in entry it was made from, `addedBy` `review`/`squad` (with `addedAt`) when added by itself (a squad, roster or auto review that named a gallery entry the board lacked), `updatedAt` the time of its last save or rename (a squad seat naming a gallery entry is filled by the teammate made from it edited last; missing in older entries), `twinOf` only on a teammate an older version made as a "twin" of another: read by nothing, and taken off by the one-time move below, `label` (the plain name), `does` (one line on what it does) and `aiOf` (an AI's own teammate) only when set. No label: the old `role` is dropped. Global then board, merged over built-ins; built-ins are the gallery (`GET /teammate-gallery`), not teammates, and the Team list leaves out the ones the user never changed. Saving at `global` also removes the board's own entry of that name (the board file can become `[]`) and starts from that entry, so what the save doesn't name (AI, model, effort, gallery, old names) stays as it was on the board. A board's own version of an AI's teammate (`aiOf`) stands in for the global one there also under another name; the same for templates. Schema: `schemas/huddle-presets.schema.json` | the Team store's save (atomic) | every read; bad entries and repeated names dropped and each entry rebuilt by `cleanPresets` (unknown fields and `role` are lost on the next save; an unknown `provider` or `addedBy` reads as none). An entry with no `provider` is read (not written) as Claude when its model is a Claude one and Claude can run, else as the gallery's AI with that AI's default model and the closest effort |
| `teammates.json` | JSON object, pretty +nl: `{default, jobs: {alerts, small}}`, handles: the default teammate for all boards and who does which job. A board's own picks: `defaultTeammate` and `teammateJobs` in its `profile.json`. Missing until the first teammate exists. Schema: `schemas/teammates.schema.json` | `Team` (`team/ai_rows.rs`; atomic, under the team's lock; a damaged file is refused, never written over) | every read (kept by its time and size) |
| `teammates-kept.json` | JSON object, pretty +nl: path of a teammates file (`huddle-presets.json`, `profiles/<slug>/huddle-presets.json`) -> handle -> `{aiOf?, label?, does?, renamedFrom?, provider}`: the fields a version from before one list of teammates drops when it saves that file. Written with every save of a teammates file; at start a row that lost one gets it back (`aiOf` only while the row runs on the same AI and no other row has it). An older version never touches it. Schema: `schemas/teammates-kept.schema.json` | `Team` (`team/kept.rs`; atomic, under the team's lock) | at start |
| `teammates-moved.json` | JSON object, pretty +nl: `{movedAt, teammates, boards, left}`, the marker of the one-time move below. Schema: `schemas/teammates-moved.schema.json` | the move (`team/moving.rs`), last | at start |
| `huddle-templates.json`, `profiles/<slug>/huddle-templates.json` | JSON array, pretty +nl, of `HuddleTemplate` `{ name, label, description, roster, rounds, maxCostUsd, report, hostRules }` (`huddle-templates.ts`); older files may lack `hostRules` (reads as `""`). Squads name teammates only: no model per seat (a seat `model` in an older file still loads and is dropped on the next save; a huddle ignores it). A seat may pin its teammate with `teammate`. Renaming a teammate rewrites the seats that name it (`POST /huddle-presets/:name/rename`). Schema: `schemas/huddle-templates.schema.json` | `Store.saveHuddleTemplates` (atomic) | every read; bad entries and repeated names dropped and top-level fields rebuilt by `cleanTemplates` |
| `huddle-notes/_all.md` | The rules for all boards. Markdown: `# Huddle notes: all roles, all repos`, a `<!-- Newest first. ... -->` line, a blank line, then `- <text> <!-- by you, 2026-11-10 -->` per rule, one newline at the end. A line's comment is the one format of both rules files, see `learned-rules.md`. A board's own `_all.md` (until Dec 2026) moves into its `learned-rules.md` at start | `team/memory.rs` `change` (atomic) | every read |
| `huddle-notes/<role>.md`, `profiles/<slug>/huddle-notes/<role>.md` | One teammate's own lines, from before Dec 2026, in the same format. At start each line becomes a fact (topic "Learned by one teammate") of all boards or of that board, and the file moves to `memory-backup/<time>/`; no run reads it any more. An older version writing one again: moved at the next start | `team/memory.rs` `move_own` | at start |
| `huddle-notes/set-aside/<YYYY-MM-DD>-<id>/` | What a deleted teammate had learned: `about.json` `{name, level, board, at}`, `general.md` and `board-<slug>.md` (its files as they were). Removed 30 days after `at` by the daily clean-up | `Team::set_aside_memory` (atomic) | not read by runs |
| `teammates-deleted/<id>.json` | JSON object, pretty +nl: one deletion of a teammate, with every value before and after: `{id, at, state, name, handle, label, level, board, desks, schedules, plan, applied, started}`. `removal` names the removal of its AI it is part of. Written before anything changes (`state: "doing"`), `"done"` after the last change, `"undoing"` while it is taken back, gone after that. `plan.memory` names its folder in `huddle-notes/set-aside/`. For a teammate with a permanent ID `plan.bot` holds its defaults in `bots-v1/active/index.json` before and after and its whole `row`, so Undo works also when an older version dropped the list's `gone`, and there are no rows or memory. Removed 30 days after `at`. Undoing an earlier deletion puts its seats into the `plan.squads` of later ones too, and takes out of their `plan.picks` and `schedules` what they had handed on from it. An older version of the board ignores it. Schema: `schemas/teammate-deleted.schema.json` | `Teammates` (`rust/board/src/teammates/delete.rs`; atomic) | at start (finishes what a stop cut off), on Undo, by the daily clean-up |
| `ais.json` | JSON object, pretty +nl: `{removed: {<ai>: {at, instead}}}`, the AIs the user took out of "Your AIs", for all boards; `instead` is the one that took over. Missing file or AI: in use. One that can't be read counts as nothing removed and is never written over. An older version of the board ignores it. Schema: `schemas/ais.schema.json` | `provider::in_use` (`rust/board/crates/base/src/provider/in_use.rs`; atomic) | at start, then kept in memory |
| `ais-removed/<id>.json` | JSON object, pretty +nl: one removal of an AI, with every value before and after: `{id, at, state, ai, name, instead, board, agents, busy, desks, over?, started}`. Written before anything changes (`state: "doing"`), `"done"` after the last change. Unlike a teammate's deletion, one that isn't done is taken back at the next start, with the `teammates-deleted/` records whose `removal` is its id. Gone after Undo or when the AI is added again, and 30 days after `at`. Schema: `schemas/ai-removed.schema.json` | `Teammates` (`rust/board/src/teammates/ais.rs`; atomic) | at start, on Undo and Add, by the daily clean-up |
| `profiles/<slug>/memory-backup/<time>-<id>/`, `memory-backup/<time>/` | The first: `learned-rules.md` (when there was one) and `_all.md` as they were before the move; a folder with `_all.md` is a whole backup. The second: the files of one teammate's lines, under the path they had in the data folder. Never removed by the board | `team/memory.rs` `move_shared`, `move_own` | never read again |
| `profiles/<slug>/learned-rules.md` | Markdown: `# Lessons learned on this board`, a `<!-- ... -->` line, a blank line, then `- <text> <!-- by you, 2026-11-10 -->` lines; the rules every teammate on this board gets in full. A line's comment says where it came from: `by you` (written on the page), `from @chat` (a teammate saved it because the user said so) or `from @<who>`, or `older line` when nobody noted it; then, when known, `, <date>`, `, huddle h_abc`, `, ticket t_abc`; it may end with `, for runs with you` or `, for all runs` (its tag, set when the lesson is learned or by the hourly sort pass). A rule is at most 200 characters (a longer one from an older version stays whole until it is edited or cleaned up); a longer one is refused, never cut. The date is the day, where the board runs, when the lesson was saved or last confirmed (a correction that repeats it changes the date, never the words), and the file is newest first by it: a confirmed lesson moves to the top, a merge keeps the newest merged lesson's place and date. Every run on the board gets the first 30 (`RULES_CAP`; over it the oldest one becomes a fact), except that an unattended tool ticket and a meeting seat skip the `for runs with you` ones. Deleted when empty | `team/memory.rs` `change` (atomic) | every read |
| `memory-facts.json`, `profiles/<slug>/memory-facts.json` | JSON object, pretty +nl: `{version: 1, facts: [{id, topic, title, text, by, date?, huddle?, ticket?, older?}]}`, newest first: what is true about all boards, or about this one. `id` is `f_...`; `by`, `date`, `huddle` and `ticket` as a rule's comment. Unknown fields are kept. Runs get the titles only. A file that can't be read is an error, so nothing writes over it | `team/memory.rs` `change` (atomic) | every read |
| `learned/pile.json` | JSON object, pretty +nl: `Pile` `{ candidates, scanned, since?, tidyAt?, sortTriedAt?, seen?, cleaned?, retry? }` (`learn.ts`); `scanned` gets a ticket's messages only once the learning call answered, in the same write as what it learned; a ticket whose call failed waits in `retry` (`{"<slug>/<id>": {tries, at, keys}}`, longest waiting first) for the hourly job, at most 3 a round and 5 tries, where a usage limit, a passing network or service error or nobody to do the job is no try; a helper's lessons (huddle status done) are added as `watching` candidates even when the side call that sorts them fails. A board lesson's candidate may also have `repeats` (why it was dropped instead of saved: it only repeats what every run reads anyway) and `sharpenedAt` (older versions), and `saveFailed` (`{tries, at}`) while it is ready but couldn't be saved; the hourly job also saves at most 3 ready `watching` board lessons a round (a stop or a failed save left them), each up to 5 tries, and first looks in `learned/changes.json` whether one was saved already; `cleaned` has the last clean-up of each board's memory, and of the one for all boards under `*`: `{at, state}`, where `state` tells whether anything changed since; a correction that matches a saved rule is added to that rule's `saved` candidate, made for it when there is none | `Learner` (atomic) | every read |
| `learned/changes.json` | JSON array, pretty +nl, of the last 500 changes of any memory, oldest first: `{id, at, kind, slug, text, old, where?, why?, by?, ticket?, sources?, moved?, edits, undoneAt?}` (`slug` null: all boards; the kinds are in `contracts/api.md`, "Changes and the clean-up"). `edits` says what each file was and became, for Undo: a rules file whole (`role: "rules"`), a facts file as the facts that changed (`role: "facts"`, no `file`: a version from before facts would take it for a rules file). Files that gain a line are written first, so a stop leaves a moved line in both places. A log that isn't a list is put aside as `learned/changes.unreadable-<time>-<id>.json` before a new one is started, and one that can't be opened refuses the change. A change is written here **before** its files, so a stop in between leaves an entry whose Undo finds nothing to do, never a change nobody can take back | `team/memory.rs` `log` (atomic) | every read |
| `learned/opened.json` | JSON object, pretty +nl: a fact's `id`, or `<slug>/<id>` for a file of Claude's own memory, -> how often a teammate opened it | `team/facts.rs` (atomic) | every read |
| `dreaming/settings.json` | JSON object, pretty +nl: `{at, boards: {"<slug>": <when it was switched on>}, suggest: {the same for Suggested work}, nextAt, nights}`. `at` is `"HH:MM"`; a board that isn't in `boards` or `suggest` has that off; `nights` has `{at, ai, weekPercent, costUsd, suggestions}` of the last nights that used an AI, for `used` (`suggestions`: null, or that part's own `{ai, weekPercent, costUsd}`). No file: Dreaming is off everywhere | `dreaming/store.rs` (atomic, one at a time) | every tick |
| `dreaming/days/<YYYY-MM-DD>.json` | JSON object, pretty +nl: `{date, nights, boards, read}` as `GET /api/dreaming/days/:date` gives them (`contracts/api.md`, "Dreaming"), with `read` (the slugs that were on, for `quietBoards`) and each change's `how`, what Undo needs: `{op: "memory", change}` (the id in `learned/changes.json`, which has the texts), `{op: "text", thing, before, after}` (the exact words taken out and put in, never the whole text), `{op: "make", thing, name, does}` or `{op: "switch", thing}`. A change's id is `d_<YYYYMMDD>_<id>`: its day is in it. One small file a day, never removed by the board | the same | when that day is opened; at start, the newest one |
| `dreaming/nights/<YYYY-MM-DD>-<n>.json` | JSON object, pretty +nl: `{at, parts: [{board, from, until, messages, notShown: {known, searches}, daysBefore, lookedUp, proposals, turnedDown, agreed, answers: {finder, proof, help}}]}`, and for Suggested work `{board, suggest: true, until, new, kept, checked: [{id, title, is}], lookedUp, answers: {pick, check, doubt}}` (`notShown`: texts cut or left out of the prompt to keep it short; `daysBefore`: lines of the look back it got; `lookedUp`: what its AIs looked up, as they asked for it): what the `n`th night of that day proposed for each part it read and each AI's whole answer. To look at by hand; no route serves it. Removed after 90 days | the same | each night (only the names) |
| `dreaming/suggest/<slug>.json` | `{version, until, shown, waiting, log}`: Suggested work of a board. Ideas were looked at up to `until`, in the project's `version` (a commit). `shown` (at most 3): `{id, title, why, size, note, proof, at, idea, ideaWhy, ideaAt, ticketId, ticketTitle}`, the `idea...` ones in the run's own words. `waiting` (at most 25, for 30 days): good ones for a later night, with the check's `note`. `log` (the last 500 offered): `{id, ticketId, title, size, at, answer, answeredAt, card, item?}`, `answer` null, `started`, `no`, `passed` (nobody answered) or `gone` (done meanwhile); `item` is what Undo puts back, until the next night. Written after all checks of a night, so a stop starts at the same place | `dreaming/suggest.rs` (atomic, one at a time) | when that board opens, each night |
| `dreaming/place/<slug>.json` | `{since, lookedBack}`: the board's records are read up to `since`; `lookedBack` (null: never) is when a night last looked at how the user worked over the two weeks before, about once a week. Written after a part's results are saved, so a stop reads that part again. No file: from a day before the board was switched on | the same | each night |
| `dreaming/journal.json` | JSON object: what one part's reviewers agreed to, `{date, board, until, shared, todo, turned, habits, habitOf, asked, refused, lookedBack}`. Written before the first change and removed after the last; one that a stop left is finished when the board starts again, and a step that was done already is not done again | the same | each night |
| `dreaming/doing.json` | JSON object, one line: `{"<change id>": how}` with the `how` of a day's change, written right before a change of the journal is carried out: after a stop it tells Dreaming's own words from ones that were there before. Removed after the journal | the same | when a journal is finished |
| `dreaming/habits.json` | JSON object, one line: `{boards: {"<slug>": {"<id>": {name, state, times, days: {"<date>": n}, seen: [{day, ref, new, at, words?}], card?, asked?, refused?}}}}`, what the user does by hand, by board: a board's AI gets only its own. `state`: `watching`, `suggested` (it has a ticket, `card`), `built`, `turned_down` or `leave`. The last 80 sightings of each are kept; one that is only watched goes after 45 days without a new one. `words`: the start of what the user typed, keys hidden. `asked`: the last day the AI was asked to offer something for it; `refused`: the day the reviewers turned such an offer down. Unknown fields are kept. The first list, `{habits: {"<id>": ...}}`, is read too and split by the board in each sighting's `ref` (`<slug>/<ticket>`); a habit seen on several boards then counts only the sightings that are kept | the same | each night |
| `dreaming/offers.json` | JSON array, pretty +nl, of the last 500 (turned down ideas go first, what the user said no to last) `{id, board, all, at, title, key, state, ticketId?, habit?, thing?, why?, noAt?, done?}`, oldest first: what was made, offered or turned down, and what the user undid, deleted or took out of the memory (`noAt`: when). The same thing comes back only with proof from after `noAt` | the same | each night; on Undo and Redo |
| `chat-page/settings.json` | JSON object, pretty +nl: `{on?, home?, main?, added?}`. No file or no `on`: the Chat page is on; only `false` is off (an older app version reads a missing `on` as off). `home`: the board the chats are kept on, saved the first time the page is used (gone: the main teammate's own board, saved again); null: a page that began as new and has none yet. With an `on` but no `home` key (from before homes were always saved) the chats are on the oldest board. `main`: the id of the main teammate the user picked for this page (none, hidden or gone: the default one). `added`: teammates the user put in the list of chats, from before every teammate was in it | `chatpage/settings.rs` (atomic) | every read |
| `chat-page/handed.json` | JSON object, one line: `{"<home>": {"<board>/<ticketId>": {bot, at, told?, wakes?}}}`, the chat that handed out a ticket last. `at`: since when it is that chat's; writing to it again doesn't move it. `told`: `{state, at}`, what the chat knows of it: `""` for nothing to tell, else the kind and which one (`form:<session>/<form>`, `review:Ready for review:<runEndedAt>`, `done:<doneAt>`...), so the same thing is told once; `wake: true` in it: the teammate is to deal with it (`chatpage/wake.rs`); `hold: true`: a question the teammate may decide, not told to the user yet (`chatpage/decide.rs`); `in`, only of a question: the teammate in whose chat it stands (missing: told before 29 Dec 2026, it stays where it is). `wakes`: how often in a row the ticket woke the chat without the user. Missing: how the ticket is at the first look counts as told. A deleted board takes its `<home>` with it (as in `seen.json`, and the folder `chat-page/<home>/`) | `chatpage/handed.rs` (atomic) | when it changed |
| `chat-page/others.json` | JSON object, one line: `{"boards": {"<board>": {"<ticketId>": {state, under?, in?, at?}}}}`, what was told of the tickets no chat handed out. `in`, only of a question: the teammate in whose chat it stands, `at` since when (missing: told before 29 Dec 2026, or taken as told without a line). `state`: as `told.state` above, `share:<since>` for a colleague's message (`under`: what was told of the ticket itself before it), or `tracked` while Tracking only keeps it quiet. An entry goes once the ticket waits no more or a chat hands it out. A board that isn't in it was never looked at: what waits there then is noted without a line. No file, or a broken one: so for every board. Removed when the page is switched off or on. An older version doesn't read it and leaves it | `chatpage/others.rs` (atomic) | when it changed |
| `chat-page/seen.json` | JSON object, pretty +nl: `{"<home>": {"<bot>": <ms>}}` | `chatpage/chats.rs` (atomic) | every read |
| `chat-page/<home>/<bot>/reminders/<uuid>.json` | Pretty JSON with newline, `{text, rev, deliveredBy?, done?, job?}`. New records keep the original words without a delivery note and the delivering job id in `deliveredBy`. The optional `job` points to the repeat. Morning alerts match the line uuid and `deliveredBy`. New reminder lines have `actionable: true`. The record precedes the line. Done or its Undo increments the revision. Later saves the next revision and job id first. A missing job means the previous revision is still open. A cancelled job reopens the row at the new revision. No old lines are rewritten. | `chatpage/remind.rs` (atomic) | page of entries or one press |
| `chat-page/<home>/<bot>/<YYYY-MM>.jsonl` | One JSON line per thing the board wrote in that chat in that month (UTC): `{uuid, ms, at, what, board, ticketId, title, text, key}`. `what`: `asks`, `asking` (it asks in another teammate's chat: a row, no news), `ready`, `stuck`, `done`, `reminder`, `asked` (another teammate wrote to this one: also `chat`, the exchange's with `board`, and `from: {bot, label}`), or `handed` and `saved`, which belong to the reply they were written during. `key`: what it stands for, so it isn't written twice (null: no check). Only added to; a cut off line is skipped, also one cut in the middle of a letter | `chatpage/lines.rs` (append) | every read, newest month first |
| `chat-page/questions.json` | JSON object, pretty +nl: `{open, closed}`, the questions teammates saved for the user. One: `{id, home, bot, at, rev, row, title, question, choices, background, snoozedUntil?, was?, sending?, request?}`; `row`: the reply of the home chat it was asked in; `sending`: an answer is on its way since this many rows (one that a stop left is settled at the next read, by whether the message with its id is in the chat; it stays while the chat can't be read), `request` that message's `requestId`; `was`: the replies it was asked in before it changed, with their choices. `closed`: the last 10 of each chat, with `closedAt`, `how` (`answered`, `dismissed`, `closed`) and `note?`. A deleted board takes its own out | `chatpage/questions.rs` (atomic) | every read |
| `chat-page/<home>/<bot>/closed-questions.ndjson` | One JSON line per closed question, as in `closed`. Only added to; nothing reads it | the same (append) | never |
| `avatars.json` | JSON object, pretty +nl: name -> `{animal?, tile?, name?}` (one of penguin, lion, tiger, fox, panda, owl, cat, bear, rabbit, koala, frog, dog, monkey, cockatoo, beaver, elephant and tile colour, exact lowercase values; `name` only on `claude`), validated before use (old cartoon fields accepted and removed on save, damaged files left untouched), at most 500. Never rewritten on startup. Schema: `schemas/avatars.schema.json` | `save_avatars` in `rust/board/crates/prompts/src/team/avatars.rs` (atomic) | every read |
| `snippets.json` | JSON array, pretty +nl, of `Snippet` `{ id, name, text, scope: "global" \| <slug>, button?, createdAt, updatedAt }`; `button` is the old "Show as button" flag: still read and kept in older files, no longer set or used by the page. A file that can't be read as a list shows as empty; the next new snippet (also Save on an offer card) copies it to `snippets.unreadable-<time>-<id>.json` first, and is refused when it can't be opened or copied (a cut-off copy is removed). Edits, deletes, a board's removal and the starters leave such a file as it is | `Snippets` (atomic) | every read |
| `snippet-declines.json` | JSON array, pretty +nl, of `{ board, ticketId, earlierId, name, text, at }`: offers to save steps as a snippet the user turned down (Not now), all boards, the newest 500. A file that can't be read as a list is copied to `snippet-declines.unreadable-<time>-<id>.json` before the next Not now replaces it | `answer` in `rust/board/crates/data/src/runloop/snippet_offer.rs` (atomic, one at a time) | each `propose_snippet` call |
| `sent-messages.jsonl` | One JSON object per line, oldest first: a message that went out from a card (`{id, at, board, ticketId (null with `bot` for one from a teammate's own chat), title, to, where, place, text, link, via, files, edited?, approvedText?}`). `via`: ticket, phone, alert, always, or none (sent without Send on its card). `approvedText` only when what went out differs from it. Never cut or rewritten; read from its end, a page at a time. A damaged line is left out | `report` in `rust/board/crates/data/src/tickets/send_cards.rs` (append, one at a time) | `GET /api/sent-messages` |
| `always-ok.json` | JSON array, pretty +nl, of `{ id, kind: "status", where, to, place, slack: {channel, thread}, board, ticketId, at, used, lastAt? }`: Slack threads whose status replies go out without asking. A file that can't be read as a list counts as empty (everything asks) and is copied beside itself before the next change | the same file (atomic, one at a time) | each `offer_message`, `GET /api/always-ok` |
| `snippet-starters.json` | JSON object, pretty +nl: `{ addedAt }`, written once the starter snippets were added, so deleted ones stay deleted | `add_starter_snippets` in `rust/board/crates/data/src/tickets/files.rs` (atomic) | every snippet list read (exists or not) |
| `attachments/<32 hex>.<ext>` | The pasted or uploaded file's bytes. Types: png, jpg, gif, webp, pdf, docx, xlsx, pptx, mp3, m4a, wav, ogg, opus, mp4 and common text/code extensions; at most 25 MB (an mp4 from `send_file`: any size; it stands in `attachments/.arriving/` while it is copied); magic bytes checked. Shared by all boards; tickets link to them in Markdown | `saveAttachment` (`attachments.ts`, plain write) | n/a |

All CORE.

### The one-time move to one list of teammates

At the daemon's start, in the background, boards from before get an ordinary teammate for every AI in use
(`team/moving.rs`). An AI is in use when it is installed and signed in, or a board, its `taskModels`, a schedule or a
ticket picked it, or the user gave it a name or a face. One step after another, each file written whole, under the
team's lock (a save or a settings change made meanwhile comes after it):

1. Each board's `huddle-presets.json`: the board's own version of an AI's teammate where its model or effort differs
   from the one of step 2. Twins lose `twinOf`.
2. Root `huddle-presets.json`: a teammate per AI in use (`aiOf`), with its saved name and the model and effort most
   boards have for it; twins as above.
3. Each board's `profile.json`: `defaultTeammate` (the teammate of the AI its tickets start on) and `teammateJobs`
   where they differ from the ones for all boards; `provider` only when none was saved and Claude isn't in use.
4. `teammates.json`: the default and the jobs for all boards.
5. `teammates-moved.json`: done.

It deletes nothing, changes no teammate that exists, keeps each file it changes as `<file>.bak-<date>` (never written
over), and may be cut off after any step: the next start goes on from there. A board whose `profile.json`,
`huddle-presets.json` or a schedule can't be read is left as it is, said in the log, listed in `left` and tried again at
each start; a damaged root file (`huddle-presets.json`, `teammates.json`, `avatars.json`) stops the move until the next
start. A later try adds only what its boards need, and gives every other board whose settings differ from a row that is
new for all boards its own version, so no board changes model. A new data folder gets only the marker.

**Until its move** (no marker yet, or the board is in `left`), and while its or the root `huddle-presets.json` or
`teammates.json` can't be read, a board works on its older settings alone: its AIs have no teammates, it has no default,
and no save of a teammate writes its `profile.json`.

**Both ways from then on:** an AI's teammate and the board's older settings for that AI (`provider`, `model`, `effort`,
`codexModel`...) always say the same. A save of the teammate writes them, a save in Settings writes the teammate (the
board's own version), so older screens and an older version of the board keep working. A setting changed while an
older version runs is not read back: the teammate wins again at its next save.

## Core: settings and connections (root)

| Path | Format | Writer, write style | Outside edits | Secrets |
| --- | --- | --- | --- | --- |
| `notify.json` | JSON object, pretty +nl, `NotifySettings` (`notify.ts`); a `telegram` part an older version saved (with its bot token) is never read into the settings, and each save copies it back into the file unchanged, so nothing of the user's is lost (`write_notify` in `notify_settings.rs`) | `writeNotifySettings`, fixed-tmp, `0600` + chmod | every read | yes (webhook URL; an old bot token) |
| `push.json` | JSON object, pretty +nl, `PushFile` `{ vapid: { publicKey, privateKey }, devices, dropped? }` (`push.ts`); VAPID keys made on first read | `PushService.write`, fixed-tmp, `0600` on create | every read | yes |
| `remote.json` | JSON object, pretty +nl, `RemoteConfig` `{ enabled, host, allowedLogin, updatedAt }` (`remote.ts`); turning phone access off writes `enabled: false` and keeps the file (it is removed only when it can't be read). Schema: `schemas/remote.schema.json` | `RemoteAccess.write` (daemon and CLI), fixed-tmp | mtime | no |
| `cloudflare.json` | JSON object, pretty +nl, mode 0600, `CfSettings` (`rust/src/outside/cloudflare/settings.rs`): `{ enabled, stage, teamDomain, aud, allowedEmails, hostname, tunnelId, tunnelName, accountId, zoneId, zoneName, dnsRecordId, appId, policyId, mcpAppId, mcpPolicyId, mcpError, error, errorStage, needsYou, updatedAt }`; every field optional (a setup stopped half way reads); `stage`: "" not started, the id of the step the setup is at (`key`, `domain`, `zeroTrust`, `cloudflared`, `tunnel`, `address`, `login`, `connector`), `"done"` when it finished. `tunnelId`, `dnsRecordId`, `appId`, `policyId`, `mcpAppId`, `mcpPolicyId` are only ever things the board made (turning off removes exactly these; `mcpAppId`/`mcpPolicyId`: the Access app on `<host>/mcp` and its bypass policy, made only while a remote agent in `remote-agents.json` is active and removed when none is; `mcpError` why they couldn't be made or removed). `error`/`errorStage`/`needsYou`: why the setup stopped (`errorStage: "off"`: turning off left something in Cloudflare). No secrets | the Cloudflare setup only (the gate never writes it), `.json.tmp` then rename | mtime + size | no |
| `cloudflare-visit.json` | `{ lastVisitAt }`, mode 0600: the last request that passed the Cloudflare gate | the gate port, at most every 5 minutes, `.json.tmp` then rename | read when shown | no |
| `remote-agents.json` | JSON object, pretty +nl, mode 0600: `{ agents: [{ id, name, keyHash, addedAt, lastUsedAt, actions, revokedAt? }] }`; `keyHash` is the SHA-256 (lowercase hex) of the agent's key, never the key; `revokedAt` marks a revoked agent (its key never works again; kept for its log); at most 50 agents that aren't revoked and 50 revoked ones | the daemon (key routes, and after each tool call of a remote agent), `.json.tmp` then rename | read once at start | no |
| `remote-agents/<id>.jsonl` | one compact line per tool call of that agent: `{ at, tool, ticket, profile, cutOff? }` (`ticket`, `profile` may be null; `cutOff: true` when a revoke cut the call off), mode 0600; past 4 MB it moves to `<id>.1.jsonl` (the one before is dropped); both stay when the agent is revoked and go only when it drops out of the 50 revoked agents kept | the daemon, appended | read from the end, a page at a time | no |
| `shares.json` | JSON object, pretty +nl, mode 0600: `{ ownerName, address: { hostname, dnsRecordId, open, closesAt }, shares: [{ id, profile, ticketId, secretHash, since, ask, lastVisitAt, askedAt, endedAt?, why?, people: [{ id, name, color, passHash, state, since, lastAt, told?, asks?, auto?, autoSent? }], uploads?: [{ name, size, at }], uploaded?, keyAlerts?: [{ at, name, keys, told }] }] }`. `keyAlerts`: keys a colleague filled in that the user wasn't alerted about yet (names only; `told`: the AI could be told to go on); also on an ended share, whose alert still comes. `secretHash` and `passHash` are SHA-256 (lowercase hex), never the link or pass. `address.dnsRecordId`: only a record the board made; it stays between shares and goes when the web address is turned off. `open`: the tunnel's list names it (whoever writes that list reads this from disk). `closesAt`: when the address leads nowhere again (24 hours after the last share); it stays, as a past time, once closed. `told`: the user was alerted that this person wants in. `auto`: the user switched on "Send without asking me" for them. `autoSent`: when messages of theirs went by themselves in the last 24 hours, at most 100 times. `asks`: they left while they had to wait, so they wait again when they come back. `uploads`: files people added that no message is known to hold; each is deleted after a day or when the share ends (`share-messages.jsonl` is asked once more first). `uploaded`: bytes of the files messages hold; both together are at most 500 MB. At most 20 open shares; an ended one goes after 24 hours | the daemon's share routes, `.json.tmp` then rename | read once at start | no |
| `shares.unsaved.json` | `shares.json` as it was before a Stop, Done or Remove that couldn't be written (a full disk). While it is there and `shares.json` isn't, a start takes the owner's name and the address from it and ends every share in it | renamed from `shares.json` when such a write fails; removed by the next one that works | at start, when `shares.json` is missing | no |
| `cloudflare-key.json` | `{ key }`: the Cloudflare API key the setup uses, mode 0600, never logged or sent back by the API | the Cloudflare setup (`/api/remote/cloudflare/key`, `ckanban remote cloudflare key`); removed by forget | read when used | yes |
| `cloudflare-tunnel.json` | `{ token }`: the tunnel's run token, mode 0600 | the setup's tunnel step; removed when turned off | read when the connector starts | yes |
| `cloudflare-tunnel.token` | the bare tunnel token for cloudflared's `TUNNEL_TOKEN_FILE`, mode 0600 | the daemon, before each connector start; removed when turned off | by cloudflared | yes |
| `cloudflared.pid` | the running connector's pid (text) | the daemon; removed when it stops; a left-behind one is ended at the next start | at daemon start | no |
| `cloudflared.log` | cloudflared's own output (appended; started again past 2 MB) | cloudflared | last line for the status | no |
| `bin/cloudflared` | cloudflared, only when the board downloaded it (no Homebrew) | the setup's cloudflared step | when started | no |
| `automation-passes.json` | JSON object, pretty +nl, `{ version: 1, passes: Pass[] }` (`integrations/passes.ts`); other top-level fields (from a newer or older daemon) are kept as they are on every write | `Passes.write` (and `ckanban-rs`, `rust/src/passes.rs`, same format), random tmp, `0600` + chmod; every read-modify-write holds an exclusive `flock` on `automation-passes.json.lock` (macOS) | every read (`board-keys.ts`: mtime/size/inode cache) | yes (API keys, OAuth tokens) |
| `connections-moved.json` | JSON object, pretty +nl, `{movedAt, count}` | `ckanban-rs` (`signin/moving.rs`), once, after every board's online tools in `board-tools.json` moved into the connection list (written last: a start cut off before it repeats only what isn't done) | at each start: present means nothing more to move | no |
| `connections-unshareable.json` | JSON object, pretty +nl, `{hosts: string[]}` | `ckanban-rs` (`signin/connections.rs`) when a sign-in answers `no_registration`: the host stops being offered for sharing | `GET /api/connections`, `POST /api/connections` | no |
| `profiles/<slug>/board-tools.json.bak-<YYYYMMDD>` | the board file's bytes as they were, `0600` | `ckanban-rs` before it moves that board's online tools into the connection list; never overwritten or removed | never | yes (headers, env values) |
| `automation-passes.json.lock` | empty file, `0600`; only its `flock` matters (Bun opens it with `O_EXLOCK`, `ckanban-rs` uses `flock(LOCK_EX)`) | made by the first locked write; never removed | n/a | no |
| `helper.json` | JSON object, pretty +nl, `HelperSettings` `{ model, night, nightOptIn, feedback }` (`helper/settings.ts`) | atomic | every read | no |
| `devices.json` | JSON **array**, pretty, **no** final newline, `Device[]` `{ name, description, capacity, addedByClaude?, lastUsedAt }` (`lastUsedAt` is always written, `null` until first used; each entry is rebuilt on load, so unknown fields are lost). Schema: `schemas/devices.schema.json` | `Devices.save`, fixed-tmp | once | no |
| `browsers.json` | JSON object, pretty, no final newline, `ChromesState` `{ browsers, listedAt, connected }` (`chromes.ts`) | fixed-tmp | once | no |
| `board-browsers.json` | JSON object, pretty, no final newline, `{ browsers: BoardBrowser[], running: Record<id, Runtime>, ownChrome: boolean, setup: number }` (`board_browsers.rs`). Each `BoardBrowser` ends with `note` (what it is for, "" or at most 120 characters), `sharing` (`"shared"`: several tasks at once, each in its own tab; `"single"`: one task at a time) and `default` (exactly one `true` in a list that isn't empty: where "Any board browser" starts). Before `note`, a browser the user signed in to by hand in its window has `handSignIns` (`{<site>: <ISO time>}`, oldest first, at most 20, left out when empty; site names and times only). `inApp: false`: the user turned "Show it inside the app" off (left out while on). `ownChrome`: the user allows picking their own Chrome (Claude in Chrome); off by default. `setup`: 1 once the one-time setup ran (see below); a file without it (Bun's, or from before) gets it at the next start. Missing `sharing` reads as `single` when the id or name contains "whatsapp", else `shared` | fixed-tmp | once | no |
| `browsers/<id>/` | Chrome's own `--user-data-dir` for a board browser (cookies, logins, `DevToolsActivePort`). Folder `0700` | Chrome | n/a | yes |
| `browsers/<id>/Default/Preferences` | Chrome's own settings. Before a start the board adds `mailto:*` to `policy.url_blocklist` when it isn't there, and leaves the rest (`browsers/no_apps.rs`) | atomic | before a start | Chrome's |
| `browsers/<id>/ckanban-history.json` | JSON object, `{ pages: [{ url, title, at, visits }] }`, newest first: pages the user opened inside the app (`browsers/history.rs`), at most 1000 (100 of one site), for 90 days. Mode `0600`. Addresses without what may be a secret; no sign-in pages | atomic | every read | no |

All CORE (for `board-browsers.json`, `running` is state that is rebuilt).

One-time setup of `board-browsers.json` (at start, when `setup` is missing or 0; then `setup: 1` and it never runs again):
- Every browser is kept, with its sharing as above (WhatsApp by id or name `single`, the rest `shared`).
- The default: the first browser that isn't WhatsApp; when there is none (only WhatsApp browsers, or a new install),
  an empty `Everyday` browser (id `everyday`, `-2`... on a clash) is added as the default, with its folder
  `browsers/<id>/` (mode 0700). Chrome isn't started.
- `ownChrome` goes on when any board (`profile.json`), schedule (`schedules/<id>.json`) or ticket (`ticket.md`) already
  picks the user's own Chrome (a `chrome` or `ask` pick, or the old single `chrome` setting). Picks are never changed.
  This look reads every board's files once, on the blocking pool, and stops at the first pick it finds.
- At every start, a list that isn't empty keeps exactly one default (the first marked; none marked: the first
  `shared` browser, else the first).

## Core: spend history (root)

| Path | Format | Writer | Notes |
| --- | --- | --- | --- |
| `spend-days.json` | compact JSON +nl: `{ "YYYY-MM-DD": { <slug>: usd } }`, huddle agents' spend, last 60 days | `addHuddleSpend` (`spend.ts`), atomic, read-modify-write | every read |
| `helper-spend.jsonl` | JSONL `{ at, kind: "helper", costUsd }` | `addSideSpend` from `helper/runner.ts`, append | mtime/size cache |
| `usage-windows.json` | compact JSON array of `{ start, end, utilization, seenAt }`, sorted by `end`, last 500, no final newline | `recordWindow` (`ticket-usage.ts`), atomic | every read |
| `plan-windows.json` | compact JSON, no final newline: `{ version: 1, plans: { claude: { fiveHour: Win[], week: Win[] } } }`, `Win = { start, end, resetsAt, utilization, seenAt, machineUsd, seenMachineUsd, sessions: { <session id>: usd } }` (this Mac's Claude Code cost in the window, all and up to `seenAt`, and per session ≥ $0.001; a message found in several transcripts, as after a conversation was copied, counts for the one made first; null until the transcript index covered the whole window), sorted by `start`. Parts never overlap: when the plan reports another window (an early reset) the new one starts at its own start or the last check of the one before, whichever is later, and the one before ends there; coming back to a window adds a part with the same `resetsAt` (missing: `end`), and its parts share `utilization` and `seenAt`. 5-hour windows kept 21 days, weekly 10 weeks, except windows with a session of an open ticket (In progress, Review, running, or in an open feature), kept up to 180 days. Started from `usage-windows.json`'s 5-hour windows when missing (that file is left as is) | the plan meter's background job (`extras/plan.rs`), the only writer, atomic, only when changed | at start |

All CORE: none of them can be rebuilt.

## State (root)

Read once and held in memory; the daemon's next save overwrites outside edits.

| Path | Format | Writer |
| --- | --- | --- |
| `messages.json` | compact JSON +nl `{ version: 1, messages: StoredMessage[] }` (helper's sent and held alerts; each new one with `by: {name, label, face}`, the teammate that told you; optional `signIn: {browserId, browserName, site}`, `automation: {board, boardName, loopId, name}` and, on an urgent one about no ticket that is over by itself, `endedAt`) | `MessageStore.save` (`helper/messages.ts`), fixed-tmp |
| `claude-signin.json` | compact JSON `{ warnedFor?: string, signedOutTold?: boolean, missingTold?: boolean }` (which sign-in notifications were sent) | `claude_signin.rs`, atomic | read at each status check |
| `claude-accounts.json` | JSON `{ accounts: [{ id, email?, org?, ready }], chosen, auto, extraCredit, limits: { <id>: { until, at } }, modelLimits? }` (times in epoch ms). `extraCredit` is "Use extra credit"; missing (an older board's list) means on. `modelLimits` holds the limits of one model only, kept while `extraCredit` is false and written only when there is one. `default` is Claude Code's own sign-in and always there. `ready` is set only after the user signed in here and Claude Code said so; a list from an older board has none, so its accounts show as signed out. Never a token. A file that isn't such a list is renamed `claude-accounts.json.corrupt-<ms>-<id>`; one that can't be read is left alone and nothing is saved over it | `claude_accounts.rs`, atomic | read at daemon start |
| `claude-accounts/<id>/` | An added account's `CLAUDE_CONFIG_DIR`, mode 0700: links to the main folder's `projects`, `skills`, `settings.json` and so on, plus Claude Code's own `.claude.json` and, off a Mac, `.credentials.json`. Folders not in the list are never used or deleted. Remove signs the account out, then deletes the folder and its links, never what they point at | `claude_accounts.rs`, Claude Code | each run on it |
| `claude-accounts/usage-<id>.json` | like `usage-last.json`, for that account | `UsageCache` | like `usage-last.json` |
| `claude-signin-child.json` | compact JSON `{ pid, startedAt, daemon }`, only while a sign-in from the board runs | `claude_signin.rs`, atomic | read at daemon start: a sign-in left by a daemon killed hard is stopped if that pid is still a `claude auth login --claudeai` group leader started at `startedAt` (±10 s); removed |
| `waits.json` | JSON (indent 1) +nl `{ version: 1, records, notifyUserAt, firstSummaryPending? }`; unreadable file renamed `waits.json.corrupt-<ms>` | `WaitStore.save` (`helper/waits.ts`), fixed-tmp |
| `helper-state.json` | JSON (indent 1) +nl `RunnerState` (`helper/runner.ts`) | atomic |
| `version-history-pending.json` | pretty JSON +nl `{ <folder path>: { at, tickets: [{ board, id }] } }`: "Turn on version history" asked while tickets edit the folder; removed when empty | `git/pending.rs`, atomic |
| `telegram-*.json` (`telegram-spend.json`, `telegram-desk-spend.json`, `-links`, `-pending`, `-updates`, `-offset`, `-frontdesk`) | left from older versions, which had Telegram; ckanban no longer reads, writes or deletes them | none |
| `board.lock` | empty; an exclusive `flock` held for as long as a daemon owns the board (macOS `O_EXLOCK` in Bun) | `ckanban-rs dev` (`rust/board/crates/base/src/lock.rs`) takes it before loading the board and exits without it (waiting up to 5 s); Bun's daemon took the same lock before P4 |
| `rust-board` | `on` (whitespace around it ignored) turns the Rust board on when `CKANBAN_RUST_BOARD` is unset; anything else, or no file, is off | the Rust trial's switch; nothing reads it since P4 (the Rust board is the only board) |
| `rust-shadow.log` | text, one line per difference: `<iso> GET <route> scope=<scope>: <ids, "missing in Rust", "extra in Rust", "order differs", or "<id> [<fields>]">`; never ticket text | the Rust trial's shadow mode (`CKANBAN_RUST_SHADOW=1`), removed in P4; nothing writes it now |
| `rust-shadow.json` | JSON (indent 2) +nl `{ startedAt, checked, differed, skipped, lastAt }`: this start's shadow checks | the same, removed in P4 |
| `rust-board-status.json` | JSON (indent 2) +nl `{ mode: "rust" \| "bun", reason: string \| null, at, pid, running, crashes: iso[] }`: what this start of `ckanban-rs dev` runs (`mode` is always `rust` since P4; `bun` only in files from before); `running` stays true until a start stops cleanly (a crash otherwise, counted at the next start, kept for 10 minutes) | `ckanban-rs dev` (`rust/board/crates/base/src/mode.rs`), atomic, at every start and stop |

## Caches (rebuildable)

| Path | Format | Writer | Notes |
| --- | --- | --- | --- |
| `session-summaries.json` | compact JSON `{ tag, items, stale? }` (`session.ts`) | atomic, at most every 30 s and at shutdown | read once; entries checked against the transcript's size and mtime. `tag` is `2:<version>:<hash>` from Bun, `2:rust:<hash>` from the Rust board (board mode); either side shows the other's summaries as `stale` (still right while the transcript is unchanged) until it has made them again |
| `usage-last.json` | compact JSON, no final newline, `{ last, lastError, attemptAt, blockedUntil, failures }` (times in epoch ms) | `UsageCache` (`usage-cache.ts`), atomic | read at start, again when its size or mtime changes (shared with the Rust server) |
| `mcp-seen.json` | compact JSON array of server names | `mcp.ts`, plain write | read once |
| `claude-ai-connectors.json` | compact JSON array of connector names | `mcp.ts`, plain write | read once |
| `claude-commands.json` | pretty JSON `{ "bundledSkills": string[] }` | `commands.ts`, atomic | read once |
| `model-versions.json` | pretty JSON `{ "versions": { "<family>": "5.5" } }` | `model-versions.ts`, atomic | read once |
| `compact-sizes.json` | pretty JSON `{ "sizes": { "<model>": { "tokens": 367154, "at": ISO } } }`: how full a Claude chat on that model was when one was last summarised by itself | `runs/compact_size.rs`, atomic, at each automatic summary | read once; an entry older than 14 days counts as none; safe to delete |
| `claude-models.json` | pretty JSON +nl `{ "models": [{ "value": "opus", "resolvedModel": "claude-opus-5-6", "displayName": "Opus 5.6", "overflow": false }] }` | `provider/claude/models.rs`, atomic, when the list Claude Code gives changed | read once at daemon start; safe to delete (read from Claude Code again) |
| `ai-models-seen.json` | pretty JSON +nl `{ "seen": { "<ai>": { "<model>": ISO or null } } }`: when each model was first seen, null for those there from the start | `provider/new_models.rs`, atomic, when a model is new | read once; decides `newModels` of `GET /api/providers` |
| `ai-update-<id>.json` | one-line JSON `{ "pid", "from", "to", "startedMs" }` | `provider/tools.rs`, atomic, only while an updater of that AI runs | read once at daemon start: a board that restarted meanwhile holds that AI's runs until the updater ends |
| `ai-update-<id>.log` | text: what the last update of that AI tool printed | `provider/tools.rs`, replaced by each update | its last 16 KB, for the reason an update failed |
| `last-update.json` | pretty JSON +nl `{ "from": "<old version>", "to": "<new version>", "at": ISO }` | `rust/src/self_update.rs` (`record_swap`), atomic, after Update now or `ckanban update` swapped the binary in | read once at daemon start for `justUpdated` of `GET /api/version` |
| `learned/scanned-at.json` | compact JSON +nl `{ "<slug>/<id>": updatedAt }` | `learner.ts`, atomic, 2 s after a change | read once |
| `profiles/<slug>/run-logs-compressed.jsonl` | JSONL `{ id, key }` with `key` = `` `${doneAt ?? updatedAt}|${runCount ?? 0}` `` | `RunLogCompressor`, append | read once per board |
| `profiles/<slug>/run-times.json` | compact JSON +nl `{ "version": 1, "filled": bool, "features": bool, "kinds": { "<task kind, card or reply>": [{ "id", "at": ISO, "ms", "build"?, "tests"?, "shell"?, "by"?, "noted"? }], "feature2" / "feature3" / "feature4": [{ "id", "at", "ms", "by"?, "late"? }] } }`: the last 40 runs that ended well per kind of work (a ticket may be there more than once; of the replies only those over 5 minutes), with the ms their builds, tests and commands took, the finish time they showed (`by`) and when they got a late note (`noted`); and the last 40 stretches of work of features with 2, 3, and 4 or more tasks | `runloop/finish_time.rs` and `feature_time.rs`, atomic, once a run ends well or a feature has rested for 15 minutes | read when a run starts, for its `finishTime`, and when a feature gets its second task or grows, for its `featureTime`. Missing or damaged: filled again from the saved tickets at the next daemon start (`filled`, `features`) |
| `automation-bin/ckanban` | `#!/bin/sh` + `exec '<ckanban argv>' "$@"`, mode `0755` | `schedules/script.rs` (`ckanban_shim`), atomic, when it differs from this program's own line | |

## Scratch and logs

| Path | What |
| --- | --- |
| `daemon.log`, `daemon.log.1`, `daemon.log.2` | The daemon's stdout and stderr (launchd sends them there; `ckanban install`). At start, over 5 MB: `.2` removed, `.1` -> `.2`, the log copied to `.1`, then truncated in place (launchd keeps it open). Lines tagged `[lag]` name slow jobs |
| `debug/daemon-<ISO with : and . as ->.cpuprofile` | V8 CPU profiles from `POST /api/debug/profile` |
| `share-tmp/<uuid>.html` | Page made from a Markdown output while it is published; removed afterwards |
| `side-calls/`, `artifact-helper/`, `signin/` | Empty working folders for short Claude calls (side calls, the artifact helper, MCP sign-in) |
| `automation-tests/<id>.sh` | A script being tested; removed after the run |
| `browsers-removed/<id>-<ms>/` | A removed board browser's folder, deleted in the background |
| `browser-files/` | Files a board browser's tools save when no run folder is given |

Temp files: `atomicWrite` leaves `<file>.tmp-<8 base36>` only on a crash. At start `sweepTempFiles` removes such files
older than 24 h, but only under `profiles/`, `learned/` and `huddle-notes/` (6 levels deep; not inside `outputs/`
subfolders). Fixed-tmp writers can leave `<file>.tmp`. A port must ignore names containing `.tmp`.

## Outside the data folder

Written by the daemon but not under `root`, listed so a port knows they exist:

- Ticket copies (worktrees): `<parent of the board folder>/.ckanban-worktrees/<slug>/<ticket id>/` (`worktreeDir` in
  `git.ts`), on branch `ck/<ticket id>-<title slug>`. Clean copies of Done or deleted tickets are removed (the branch
  stays); a copy with changes is kept, and 3 days after Done its dependency folders are removed (`git/trim.rs`).
  Only folders named like a ticket id are ever treated as left behind; a copy whose ticket is running or hosts a
  huddle that isn't closed is skipped (Free up space too). `CKANBAN_RUST_DELETE=0` makes all of this
  report-only (`<data>/rust-board-dryrun.log`).
  Instant clones (feature copies) are made in a scratch folder `.ckclone-<pid>-<ns>/` (git) or
  `.ckclone-plain-<ticket id>-<ns>/` (plain folder) next to the copies and renamed or registered into place; one left
  by a stopped daemon is removed before the ticket's next copy. Python environments (a folder with `pyvenv.cfg`) are
  never cloned into a task's copy.
- Plain-folder task copies hold `.ckanban-folder-copy.json`: `{ v: 1, ticket, project, madeAt, files: { <relative
  path>: { c?: St, p?: St, pc?: <ns>, clash?: <sha1 | "gone" | "link:<target>"> } } }`, where `St` is `[size,
  mtime ns, kind (0 file, 1 symlink, 2 other), mode]`, `c` the file in the copy and `p` in the project folder when
  both last agreed, `pc` the project file's status-change time. Written atomically (`<name>.tmp-<pid>` renamed); its
  presence (and no `.git`) is what marks a folder as the board's copy. When a file changed on both sides, the project
  folder's version is put next to the task's as `<file>.from-project-folder` for the task to merge by hand and
  delete; a copy back refuses while any is left. Packages, version-control folders, `target`, `.next`, `.venv` and
  Python environments are never copied either way.
- Undoing a run in a folder without version history: before a run edits a plain project folder (no commits) in place,
  every file the board looks at (packages, version-control folders, `target`, `.next`, `.venv` and Python
  environments skipped, as for task copies) is cloned one by one (APFS clones, never a byte copy; at most 3 seconds,
  else the run starts without one) into `<parent of the board folder>/.ckanban-snapshots/<slug>/<ticket id>-r<run>-<ms>/before/`.
  Its marker `.ckanban-run-undo.json` is `{ v: 1, id, board, ticket, run, project, task? (the task's id, for its work copied in), madeAt, madeMs, state ("taking",
  "running", "ready", "undoing", "undone", "redoing", "redone"; a cut-off undo or redo finishes on the next try), overlapped, before?: { <path>: [St, ctime ns] } (dropped at the run's end),
  changes: [{ path, change ("added", "changed", "deleted"), after?: Fp, restored?, undone?: Fp }], kept: [{ path,
  why }] }`, `Fp` being `{ st: St, c?: <ctime ns>, h: <sha1 | "link:<target>"> }`. An undo clones the run's
  versions into `redo/` first. At most 10 snapshots per board folder and none older than 14 days: the rest are
  removed after each run and at daemon start (only folders with the marker; report-only with `CKANBAN_RUST_DELETE=0`).
  A run that changed nothing keeps no snapshot. A task's work copied into the folder gets the same snapshot, named
  `<main ticket id>-t<ms>`, with the main ticket as `ticket` and `run` 0; `changes` holds only the files copied in. One
  left in state "taking" or "running" by a stopped daemon has no entry and goes with the pruning; while one in state
  "running" is there, the same `task`'s next work gets no snapshot (its Undo would cover only the rest of the files).
- `tickets/<id>/run-undo.json` (in the data folder): `{ runs: [{ id, run, task? ({ id, title }: a task's work on its
  main ticket, `run` is 0 then), startedAt, endedAt, durationMs, costUsd?, lines?, reviewFiles? (runs only),
  overlapped, state ("ready", "undone", "redone", "nothing", "unavailable"), why? (unavailable), count?, files?:
  [{ path, change }] (first 100), kept?, done?, undoneAt?, redoneAt? }] }`, the last 20 runs, written atomically.
- Claude session transcripts: `$CLAUDE_CONFIG_DIR/projects/...` (default `~/.claude`), written only by fork and rewind.
- The launchd job: `~/Library/LaunchAgents/<label>.plist` (`launchd.ts`, `ckanban install`).

#### Personal page history and home turns

In bots-v1/active/<id>, each page keeps revision and text plus previous (random key in the sibling
<page>.history directory), kind, at and cutoff (Unix milliseconds). The atomically replaced page publishes
the history link. Ignore unreachable files. pages.lock serializes final draft checks and page publication.
The bot generation changes on Agent edits even when the owner switches back before sending another message.

profiles/<slug>/chats/home<id>.json keeps the active session, homeBot (settings captured at send), homeStamp
(profile generation and page revisions), homeSourceMs and homeTurns. Completed messages are private files
in home<id>.turns/<n>.json (1-based user, assistant, at, sourceMs, provider). Read only through homeTurns.
The same id on another board has a different session and different turn files.
On the Chat page the file also has homeQueue (`[{id, text, at, ms, by?, typed?}]`, the messages waiting their turn, oldest
first; one leaves it in the same write that makes it homePending, whose typedMs is then the time it was written; homePending has the message's by and typed too, and acted: true once a try at it had used a tool: after a usage limit or a sign-out only the user's Try again then sends it; it lasts over later tries until the reply is there), homeSize (`{tokens, at, turns}` of the session after its
last reply, `tokens` null when its AI doesn't say) and homePageTurns (how many of homeTurns were given there: they don't
switch Look around on). homeWoke: up to when (ms, a `told.at` in handed.json) the board's news were woken for, written before that reply starts
and put back when the wake was cut off; homeWakeAfter: no wake before then (ms, after a usage limit, or 15 minutes after a wake that found the AI signed out); homeRetryNext: Retry was pressed while a wake worked, so homePending goes next; whatever is asked takes it away, and so does the user's Stop on the page. homeStamp has a fourth part, "chat page", there.
homeFresh: the chat's fresh starts (`/clear`), oldest first (`[{id, ms, back?}]`). Every message sent, and reply finished, up to `ms` is from before it: the next session gets none of them. back: the session as it was, for Undo; only until the user's next message. A fresh start
stands in homeQueue as `{id, text: "/clear", at, ms, fresh: true}`, its Undo as `{id, text, at, ms, undo: "<the start's id>"}`, so both wait their turn like a message. homeMissed: after an Undo, the session knows the turns up to this number; the board tells it the later ones. No turn file is changed or removed by either.
homeTrips: the teammate's trips to other boards that have no answer yet (`[{board, name, chat, asked, words, started, ended, state, said, depth, tries, kicked, again}]`; asked is the sourceMs of the turn that sent it, words the user's own
message of that turn, state away, back, failed or stopped, said what it brought back or why not). The turn file of an answer to them has trips (`[{board, name, chat, state, took, why?}]`), written in the same change that takes them out of homeTrips.

profiles/<slug>/chats/trip<8 characters>.json is a trip's own chat on the board it went to: a quick chat with trip (`{home, bot, asked, words, sent}`: the board and teammate it was sent from) and tripBack, its report once it has ended. Its files are in trip<...>/outputs. It is in no list of chats.
A message to another teammate is a trip whose chat is that teammate's. Its entry in homeTrips also has to and toName, after (0, else the number of the answer's turn in which the teammate wrote on: it belongs to the question that answer was for) and row (the question it stands under on the page). homeHalted, in the asking teammate's own chat: the teammates whose exchange the user stopped and when (`{"<bot id>": ms}`), until a later message of the user. trip then also has up (`{board, chat}`, the chat that asked when that
is a trip's too), to, toName, from, fromName, fromHandle, ask and first (the last and the first message), mark (the last message's own id, so the record notes it once), and top (`{board, chat}`, the exchange whose record holds its messages; null: its own). A trip's chat that asked others keeps them in homeTrips of its own. tripTurn: the number of its turn; tripAnswers: up to which question that turn tells it answers; tripUnsent: its last message hasn't gone out yet (true, or up to which question it tells the answers); tripOver: `{state, at}`, how and when it ended; halted: when (ms) the user
stopped it, and until they write again nothing goes on with it. trips in a turn file has to (`{bot, label}`) as well.
trip<...>/talk.jsonl is the exchange's record: one JSON line per message, `{n, ms, at, key, what, from, fromName, to, toName, text}`, what said, failed (text: why) or stopped, n the number of messages so far, key (`<chat>:<turn>`, null for a question) so that an answer is noted once. Only added to, read from its end; a cut off line is skipped.

Forms and cards on the Chat page: a turn file also has cards (`[{uuid, done?, taken?, ...}]`, one kind of card each, as in `contracts/api.md` "Forms and cards"; taken: a press is on its way since, ms), steps (`[{id, text, error?}]`, at most 200), stepsLeft, session (whose record has the steps whole) and said (`[{at, text}]`, at most 200: the short messages before the answer, at: how many of steps came before; rows from before January 2027 have none). Only cards change after the file is written, by the user's press. The chat's file has
homeTell (`[{ms, text, wake?}]`, at most 20: what the user did with cards, told in every turn until a reply that began later is done; wake: how many more times the board starts one for it) and sendCards, as a ticket's. In chat-page/questions.json a form's question has form (`{uuid, count}`), its card. No file here ever holds a key's value.

### Assignment after personal bot activation

`bots-v1/active/index.json` also stores `routing` with `core` (optional ID), `boards` (slug to ID or null to clear a migrated override) and `hidden` (IDs). `routing.homes` (ID to slug, missing when nobody has one) holds the teammates' home boards; one whose board is gone counts as none. `gone` (missing when nobody was deleted) lists the deleted teammates, each `{bot, at, place, hidden, home?}`: the row as it was in `bots`, when, and where it was, for Undo. Nothing can pick them; they only name old work, for good, and their handles may be somebody else's by now. Missing routing uses migrated defaults. The same revision guards edits and defaults. No assignment operation rewrites a historical handle. Ticket, schedule, guest, quick chat, taskModels and job teammate keys accept bot IDs. Ticket provider/model/effort capture the selected settings. Old account pins are historical only. Original preset rows stay in the backup. Existing aiOf rows and the ones the user made seed the registry. The immutable origin is independent of the current agent. Missing historical links leave provider-only desks empty. Ordinary chats store the initial selection in `botSeat` and resolve the same ID’s current profile for replies. Guest turns keep their selected settings in `botSeat`. The original names and AI-only assignments resolve against the backup scopes, including rename dates. Rollback tests use the disabled index before any ID assignments.

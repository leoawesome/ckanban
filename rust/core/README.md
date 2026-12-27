# ckanban-core

The Rust port's library: plan usage (`GET /api/usage`) and today's spend (`GET /api/spend`), and the data folder
(every saved file of `contracts/data-files.md`, read and written byte for byte like Bun). It has no HTTP
server and no proxy: the `ckanban-rs` server in `rust/src/` and the board's crates call it, as members of one workspace. Every answer is a
`serde_json::Value` with Bun's keys, key order and number formatting, so the server sends it as is.

## What it matches in Bun's `src/`

Bun's files are in version history (`git show fca356b2:<path>`).

| Rust | Bun |
| --- | --- |
| `host.rs` | the computer's word in text the user reads: "Mac" on a Mac, "computer" on Linux |
| `procs.rs` | Linux: processes and connections from /proc (lock holder, a connection's caller, listeners, parents, programs), used where a Mac runs lsof or ps |
| `home.rs` (`DataDir`, `Profile`) | `defaultRoot()`, profile and ticket paths, `listProfiles`/`getProfile` in `src/core/store.ts`; `list_profiles` is the one place that sorts the boards: the user's own order (`board-order.json`), then by creation date |
| `atomic.rs` | `atomicWrite` in `src/core/atomic.ts` (`<file>.tmp-<8 chars>`, then rename) |
| `record.rs` (`JsonRecord`) | `JSON.parse` + rewrite: fields Rust doesn't know stay, in place |
| `usage.rs` (`UsageClient`) | `src/usage/usage.ts`: credentials (keychain unless `CKANBAN_NO_KEYCHAIN=1`, then `$CLAUDE_CONFIG_DIR/.credentials.json`), `CKANBAN_USAGE_URL`, the async request (reqwest, 10 s timeout) |
| `usage_cache.rs` (`UsageCache`) | `src/usage/usage-cache.ts`: 4 min reuse, 1 min gap, 429 backoff, `usage-last.json` in Bun's exact format |
| `claude_accounts.rs` (`Pool`) | the user's Claude accounts: their folders, which one new work uses, moving on at a limit, safe removal (`claude-accounts.json`) |
| `usage_windows.rs` | `recordWindow` in `src/usage/ticket-usage.ts` (`usage-windows.json`) |
| `spend.rs` (`SpendIndex`) | `SpendIndex.today()`/`recent()` in `src/usage/spend.ts`, `readSideSpend` in `src/runs/side-call.ts`, compressed logs from `src/runs/run-log.ts` |
| `time.rs`, `jsnum.rs` | `toISOString`, `Date.parse`, `dayKey`, and how `JSON.stringify` writes numbers |
| `jskeys.rs` | JavaScript's key order: index keys (`"1"`, `"42"`) first in number order, then insertion order |
| `datafile.rs` | Each JSON file's format (`formats::*`: pretty or compact, final newline, atomic / fixed `.tmp` / plain, `0600`), `read_json`, `write_json` |
| `jsonl.rs` | `appendFileSync` of one line, `readJsonl`, `readJsonlPage` (pages from the end, plain or `.gz` run log), the huddle log's read-since-offset |
| `yaml_write.rs`, `yaml_read.rs` | `YAML.stringify` / `YAML.parse` of the `yaml` package (v2, core schema), for ticket front matter |
| `ticket.rs` | `parseTicket`, `serializeTicket`, `withoutAddOn`, `createTicket`'s field order, `updateTicket`'s merge, the corrupt-ticket placeholder |
| `layout.rs` | Every data file's path, the id checks, `newTicketId` |
| `floating_ais.rs` | new in Rust: `floating-ais.json`, the user's floating chats (switched off, switched on, order), app wide; reads old Claude face ids and saves one Claude |
| `json_dir.rs` (`JsonDir`) | `src/core/json-dir.ts`: a folder of JSON files cached by mtime and size, live entries re-stat'ed |

How the server uses it: `UsageCache::for_daemon(&DataDir::from_env(), UsageClient::from_env())` and
`cache.get(fresh).await` for `/api/usage` (always 200); `Arc::new(SpendIndex::new(DataDir::from_env()))` and
`index.recent().await?.to_json()` for `/api/spend` (an error means `profiles/` is missing, a 500 in Bun too).

## The data folder

Values are `serde_json::Value` in Bun's key order with JS number text, so fields Rust doesn't know survive a rewrite
in place. Everything is plain blocking file work: a server runs it with `spawn_blocking` (or a background thread)
instead of Bun's `pauser()` slices. Not here but in the board's crates: masking saved keys before an append
(`maskSaved`), a board's ticket listing and its order (`entryOrder`), restoring and compressing run logs, the
activity and schedule history digests, and the Claude session change feed.

## Usage and spend files

- Usage: `usage-last.json` is written by atomic rename in Bun's format and read again when its size or change time moves,
  so a check another process made counts too (the minute gap, the 4 minute reuse and the 429 wait).

## Testing

```sh
cd rust && ~/.cargo/bin/cargo test   # the whole workspace (or -p ckanban-core)
```

`tests/fixtures/` holds inputs with Bun's answers in `expect` (usage bodies, logins, HTTP replies, cache scenarios
with a fake clock, a whole data folder for spend). `tests/all/fixtures.rs` checks Rust gives the same JSON.
The answers were recorded from Bun before P4; after a deliberate change, edit the expected answer by hand.

`tests/fixtures/data/` is the same for the data folder: `yaml.json` (YAML cases, many of them random, with Bun's
output) and `home/` (a data folder written by Bun's Store and writers). `tests/all/data.rs` checks Rust parses and writes
them back byte for byte. To check a real data folder, read only:
`CKANBAN_PARITY_HOME=~/.claude-kanban cargo test -p ckanban-core --test all data:: -- --ignored --nocapture`.

## Known gaps (edge cases Bun handles by accident)

- `Date.parse` covers ISO 8601 and HTTP dates, not every legacy form V8 accepts.
- A board whose `profile.json` has no `slug` is skipped (Bun would throw); a non-number in `spend-days.json` counts
  as 0 (Bun would concatenate strings).
- Logs are summed in the order the OS lists folders, as in Bun; a different order would only move the last digits.

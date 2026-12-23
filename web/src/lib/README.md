# lib

Plain helpers with no React components that several features use: the API client (`api.ts`, code in `api/`), time, fuzzy search, models, drafts, links, layers, motion and the like. Some (`fuzzy.ts`, `models.ts`) are also imported by the server in `src/`, so they stay free of DOM and React.
`api/`: `types/` holds the shapes the daemon sends, one file per feature (re-exported by `types/index.ts`); `request.ts` the fetch wrapper and the live event connection; `client.ts` the `api` object. `lane.ts` sends the background calls that may wait seconds for the board's first check of the AI tools one at a time, so they never take all of the browser's six connections; a new page-load call that needs the AIs' state goes through `aiLane` in `client.ts`. Import from `lib/api`.
`boardDown.ts`: whether the board answers this page (a failed request or a dropped live connection starts the checks); the strip in `features/offline` and the error toasts read it.
`boardOrder.ts`: the order boards are listed in (main boards, then the folded "Less used" ones) and which boards the 1…9 keys reach; the header menu, the B dialog, ⌘K and the board keys use it.
`host.ts`: which computer the board runs on (`host` of `/api/version`, set by App): `machine()` gives "Mac" or "computer" and `fileApp()` "Finder" or "folder" for text the user reads; `hostKind()` hides Mac-only controls (the folder chooser) on Linux.
`plan.ts`: the shared plan % formatter (`planPct`), the dollar formatter for where dollars remain (`dollars`), `planOf` (one window from a `PlanUsed`) and `usdToPlanPct` (a dollar limit as plan %); the plan types are in `api/types/usage.ts`.
`handleName.ts`: a teammate's or squad's handle in words when no name was typed ("qa-lead" is "QA lead"); the server's twin is `rust/board/crates/base/src/team/names.rs`.
`aiGaps.ts`: what a ticket's AI can't do, in plain words: one reason per missing capability (the greyed Fork, Rewind and / rows say it) and the line at the top of a non-Claude chat.
`askLine.ts`: the bold sentence of a reply that says what the user must do (Need me cards); the server's twin for the Inbox is `rust/board/crates/data/src/index/ask.rs`, and both answer the cases in `test/fixtures/ask-line.json`.
`pageWait.ts`: for tests only: wait for something to appear (`until`, or `find` for a selector) or for the page to finish drawing (`settled`), instead of a fixed sleep a busy Mac overruns.
A helper only one feature uses lives in that feature's folder.

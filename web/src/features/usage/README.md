# usage

The Codex tab shows a five-hour box and column only when a run reported that window.

Plan usage and spend. The header (`UsagePill.tsx` `StatusPill`): the board's run count, then one meter per Claude account and per other AI that reports plan windows; a click opens the popup with one row per AI (the 5-hour and the longer window side by side), a note when an account is full, the runs line and "Claude accounts ›". The phone More sheet shows the same list (`UsageBox`). The shared parts are in `PlanUsage.tsx`; the rules and words (rows, meter %, chips, note, reset words, "+N" fold, the More dot) are plain helpers in `planRows.ts`. The per-ticket Usage tab is `UsagePanel.tsx`; cap and limit text in `capText.ts` and `limitText.ts`. Handing a ticket at its limit to another AI: `HandoffButtons.tsx` (one "Continue on Codex" button per AI that is set up, from `GET .../handoff`; a ticket that used Chrome or Connections confirms first; `POST .../handoff`), its words in `handoffText.ts`.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

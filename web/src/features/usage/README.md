# usage

The Codex tab shows a five-hour box and column only when a run reported that window.

Plan usage and spend. The header (`UsagePill.tsx` `StatusPill`): the board's run count, then one meter per AI that reports plan windows; a click opens the popup with one row per AI and one line per limit (label, bar, %, reset time; no line for a limit the AI doesn't have), a note when Claude is full and the runs line. The phone's Menu opens with the same list (`UsageBox`). A click on Claude's 5h line opens "What used the 5 hours", a view of its own (`PlanSessions.tsx`, words in `planUse.ts`): the tickets and chats of one 5-hour session by share, with arrows to the last 7 days (`GET /api/plan/sessions`). The shared parts are in `PlanUsage.tsx`; the rules and words (rows, meter %, chips, note, reset words, "+N" fold, the Menu dot) are plain helpers in `planRows.ts`. The per-ticket Usage tab is `UsagePanel.tsx`; limit text in `limitText.ts`. Handing a ticket at its limit to another AI: `HandoffButtons.tsx` (one "Continue on Codex" button per AI that is set up, from `GET .../handoff`; a ticket that used Chrome or Connections confirms first; `POST .../handoff`), its words in `handoffText.ts`.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

# rail

The computer's page buttons (`Rail.tsx`): a column of icons over the full height at the window's left edge, on every page. From the top: Board, Chat (while the Chat page is on), Inbox, Activity, Schedules, Team, Memory, Dreaming, a short line, New ticket as an outlined +; Board settings at the bottom. The column is one step darker than every page (`--rail-bg`); the page showing is a light tile in it. Phones don't show it: they use the labelled bottom bar (`app/PhoneNav.tsx`).

- **Counts:** `badge` is the number on the icon, `says` what it means. Activity has no badge or dot. Board has no visible number and Chat hides its number on its own page; `says` stays in the name.
- **Names:** hover or keyboard focus shows the name, the key and `says` to the right of the icon. The column scrolls in a low window, so a tip is fixed to the window at its icon's height (`--tip-y`).
- **The Chat page's own buttons:** while its teammates column isn't on screen, Browser and ⋯ stand above Board settings (`tools`, `more`; `ChatPage` says so through `onMates`). ⋯ and the plan use window open beside the column.
- **Room:** `.app` keeps `--rail-w` free on the left. Sums in code use `RAIL_W` (`app/panelState.ts`), and what stands in the middle of the window (messages, "Go to…") counts `--page-left`. Something new that is fixed to the window's left or middle must too.
- A ticket's page inside the Chat page has no column (`framed` in `app/App.tsx`).

Styles use the `.rail-` prefix in `app/styles.css` (MASTER.md, "Icon column").

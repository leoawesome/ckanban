# ckanban design system (MASTER)

Source of truth for every screen in `web/`. A page file in `design-system/pages/` may override a rule here; nothing else may.
Built with UI UX Pro Max 2.15.0 (`ui-ux-pro-max` + `design-system`) from the tokens at the top of `web/src/app/styles.css` as of 2026-11-15. The tokens in section 1 to 8 are live in `web/src/app/styles.css`; the findings it was checked against are in `audit.md` next to this file.

**Enforced by `bun run test`** (`scripts/style-scale.ts`, `scripts/style-scale.test.ts`): in `styles.css` and in inline `style={{…}}` in any `.tsx` under `web/src/`, a raw colour, an off-scale text size, weight, corner, shadow or icon size, or a padding, margin or gap that isn't a spacing token, or a raw `z-index` of 10 or more, fails the build.

**Product:** developer productivity kanban board that runs Claude sessions. Used as much on a phone (390px, touch) as on a Mac (1280px+, keyboard).
**Style:** Flat, warm, quiet. The skill's `--design-system` run for "developer productivity kanban tool warm minimal" picked *Flat Design* (2D, no gradients, clean lines, typography first, 150-200ms colour transitions), which matches the app today. It also offered a teal palette and Inter as a web font; both are rejected (see "Decided against" at the end). The warm neutral background and orange brand stay: the contrast checks below show they pass once three small fixes land.
**Density dial:** 8/10 (dashboard). **Motion dial:** 3/10 (subtle).

Token layers (design-system skill): primitives are the hex values below; semantic tokens are the CSS variables; component tokens are not used (components read semantic tokens directly). Components never use raw hex, rgb, hsl or named colours. Raw colours are allowed only:
- in a custom property definition (`--name: #…`), which is how tokens are defined. The token blocks are at the top of `styles.css`; the only other ones are the tag hues (`--tag-bg`/`--tag-fg` built from `hsl(var(--tag-h) …)`).
- in `mask` / `mask-image` gradients, where only the alpha counts.
- in data palettes in `.ts` files (avatar colours, context-chart colours) and the avatar artwork in `AvatarFace.tsx`; these are content, not interface chrome.
Tints of a token use `color-mix(in srgb, var(--token) N%, transparent)`.

**Pinned card.** A pinned card shows the opposite theme. The theme blocks carry a second selector (`:root[data-theme="dark"] .card.is-pinned` in the light block, `:root:not([data-theme="dark"]) .card.is-pinned` in the dark one), so it uses the same tokens instead of a copied palette.

---

## 1. Colour tokens

Names are the CSS variables. Contrast is measured against the token in the "on" column (WCAG 2.x formula). Rows marked **changed** or **new** were added or changed on 2026-11-15; see section 12.

### Surfaces and text

| Token | Light | Dark | Use | Contrast check |
|---|---|---|---|---|
| `--bg` | `#f6f7f9` | `#0d1118` | Page, board background (the bento tiles sit on it), chat background | |
| `--surface` | `#ffffff` | `#161b25` | Bento tiles, dialogs, panels, menus, top bar | |
| `--row` **new** (2026-12-20) | `#ffffff` | `#1f2535` | A card row on a bento tile: lighter than the tile in dark mode so rows lift off it | text 17.7 / 13.5 on it |
| `--surface-2` | `#eef0f4` | `#222939` | Hover fills, inline code, banners, fields | |
| `--border` | `#e3e6ec` | `#2a3142` | Dividers and card edges only (decorative, no 3:1 needed) | 1.33 / 1.34 on surface |
| `--border-strong` | `#7a8194` | `#7d869b` | Outline of anything you type in or toggle: inputs, selects, checkboxes, switch track off, segmented controls | 3.53 / 3.33 on surface, 3.24 / 3.72 on bg |
| `--text` | `#121826` (orca navy ink) | `#eef1f6` | Body text, titles | 17.7 / 15.2 on surface |
| `--muted` | `#545c6e` | `#a7afc0` | Secondary text, labels, timestamps, placeholders | light 4.90 on accent-soft (was 4.47, fail), 5.19 on surface-2; dark 4.74 on accent-soft |
| `--chat-bg` | `var(--bg)` | `var(--bg)` | Behind the messages in every chat (ticket chat, quick chats) | |
| `--them-bubble` | `var(--surface)` | `var(--surface)` | Claude's reply bubbles and the typing bubble, cards in the chat | |
| `--me-bubble` | `var(--accent-strong)` | `var(--accent-strong)` | The user's own chat bubble (filled brand orange) | |
| `--on-me-bubble` | `var(--on-accent)` | `var(--on-accent)` | Text on `--me-bubble` | 5.21 / 6.21 |
| `--scrim` **new** | `rgba(20, 18, 15, 0.42)` | `rgba(0, 0, 0, 0.55)` | Behind dialogs, sheets, confirm, ticket panel on phone | |
| `--scrim-soft` **new** | `rgba(20, 18, 15, 0.2)` | `rgba(0, 0, 0, 0.35)` | Behind the desktop ticket panel and task sheet (board stays readable) | |
| `--av-dark-edge` **new** | `transparent` | `#4a4742` | The faint edge round the black avatar tile, so it still reads as a circle on a dark page (the white tile has its own edge) | |
| `--av-cream-edge` **new** | `#e6d3b8` | `#5a4c3c` | The warm edge round the cream avatar tile (Claude's default), so it reads as a circle on light and dark pages | |

### The desk **new** (2026-12-17)

Wood for the desk every ticket has (`features/desk`), and the amber of "you must act" as a fill.

| Token | Light | Dark | Use | Contrast check |
|---|---|---|---|---|
| `--desk-top` | `#d8a877` | `#7d5b3e` | The close-up desk's table top, the bench's plank | decoration |
| `--desk-front` | `#c08a57` | `#5f432c` | The close-up desk's front, the bench's legs | decoration |
| `--desk-line` | `var(--border)` | `var(--border)` | The desk's edge: steps not done yet, and the plain edge of a ticket without steps | decoration; the edge's text alternative says "3 of 7 steps done" |
| `--need-fill` | `#d98a00` | `#e2b04a` | The "!" mark on a face and the step that waits, only when the user must act (never for resting). **Never text**: that is `--warn` | 2.8 / 7.9 on surface, so a word always stands next to it |

### Same in both themes

| Token | Value | Use |
|---|---|---|
| `--paper` | `#ffffff` | Always-white surfaces: PDF and web pages in Outputs, QR code, switch thumb |
| `--on-color` | `#ffffff` | Text and icons on a saturated fill that doesn't change with the theme (avatars, file tiles, colour swatches) |
| `--shade` | `#000000` | Only inside `color-mix` for dark tints (PDF placeholder shimmer, swatch icon shadow) |
| `--term-bg`, `--term-text`, `--term-muted`, `--term-prompt` | `#1f1e1b`, `#ecebe6`, `#9c998f`, `#e0805e` | The always-dark command block in chat, the PDF zoom bar, and the stage behind a photo in the photo viewer |
| `--file-any`, `--file-pdf`, `--file-doc`, `--file-xls`, `--file-ppt`, `--file-img` | `#74716a`, `#d0453a`, `#2b5fb8`, `#2f7d4f`, `#c8632a`, `#7a5bb5` | File type tiles (with `--on-color` text) |

### Brand

| Token | Light | Dark | Use | Contrast check |
|---|---|---|---|---|
| `--accent` | `#121826` | `#e6e9f0` | Focus ring, active tab underline, borders, drop target, decoration. **Never text** | 3.57 on bg, 3.90 on surface (non-text 3:1 passes) |
| `--accent-strong` | `#121826` | `#eef1f6` | Filled primary button, filled badges, the logo tile | `--on-accent` on it: 17.7 / 16.7 |
| `--accent-text` | `#121826` | `#eef1f6` | Emphasized text and links styled as brand | 5.88 on surface, 4.74 on accent-soft, 5.02 on surface-2 |
| `--on-accent` | `#ffffff` | `#0d1118` | Text and icons on `--accent-strong` | |
| `--accent-soft` | `#e6e9f0` | `#283044` |
| `--lime`, `--on-lime` **new** (2026-12-20) | `#c6f24e`, `#121826` | same | The one bright pop: only the New ticket button (dock tile, phone top bar) and the dock's selected dot, always with ink on it. **Never text, never on white without an edge** | ink on lime 13.7; lime tile edge `--border-strong` 3.9 on the light dock | Selected chip, drop column, "on" states, dark user bubble | |

### Status (each has a text colour and a soft fill; text on its own fill passes 4.5:1)

| Token | Light | Dark | Use | On surface / on own soft fill |
|---|---|---|---|---|
| `--ok`, `--ok-soft`, `--on-ok` | `#17784a`, `#e2f3e9`, `#fff` | `#62d39c`, `#16301f`, `#0d1118` | Done, passed, live; the Done tile's count | 5.49 on surface (light), 9.29 (dark) |
| `--warn`, `--warn-soft`, `--on-warn` | `#955200`, `#fcefdc`, `#fff` | `#ffc062`, `#36290f`, `#0d1118` | Needs you, waiting; `--on-warn` is text on a `--warn` fill (the phone Inbox's Snooze swipe, 5.98 light / 8.8 dark) | 6.03 / 5.31, 10.65 / 8.76 |
| `--err`, `--err-soft` | `#b3261e`, `#fbe2df` | `#ff8f86`, `#3d2320` | Failed, destructive | 6.54 / 5.31, 6.15 / 5.63 |
| `--info`, `--info-soft` | `#2353cc`, `#e4ecfc` | `#8fb2ff`, `#1b2745` | Running, links; the In progress tile | 6.60 on surface, 8.20 (dark) |
| `--plan` **new** (2026-12-20) | `#6a3db5` | `#c8a8ff` | The Planning tile's count, the Planning kind chip | 7.12 / 8.62 on surface |
| `--badge`, `--on-badge` **new** (2026-12-20) | `#c0262d`, `#ffffff` | same | Red count badges (the dock's Need-you count, urgent Inbox count) | 5.90 |
| `--tile-mix` **new** (2026-12-20) | `9%` | `8%` | How much of its status colour a tinted tile (Need me amber, In progress blue) takes | text 15.5 / 13.0 on the tints; counts 5.3+ |
| `--star` | `#a67800` | `#e8b23a` | Star icon only (non-text) | 3.96 / 8.13 |
| `--st-running`, `--st-review`, `--st-planning`, `--st-done` | `var(--info)`, `var(--warn)`, `var(--plan)`, `var(--ok)` | same | Ticket status colours: column title dots, running card edge, run timer, command bar status. Aliases, so their contrast is the token they point at | as `--info` / `--warn` / `--accent-text` / `--ok` |

### Chat teammates **new** (2026-12-07)

| Token | Light | Dark | Use | On surface / on its own tint |
|---|---|---|---|---|
| `--agent-explore` | `#2b5fb8` | `#86aef0` | Explorer (explore tasks): face, name, tint | 6.12 / 5.40, 6.98 / 5.39 |
| `--agent-build` | `#6f4fb0` | `#b9a0ec` | Builder (build tasks) | 6.14 / 5.40, 6.96 / 5.37 |
| `--agent-test` | `#2a7046` | `#6cc28e` | Tester (test tasks) | 5.99 / 5.28, 7.29 / 5.59 |
| `--agent-review` | `#0f6a70` | `#63c6cb` | Reviewer (review tasks) | 6.33 / 5.56, 7.84 / 5.90 |
| `--agent-fix` | `#a3336b` | `#ee8fbd` | Fixer (fix tasks) | 6.48 / 5.66, 6.96 / 5.38 |
| `--agent-tint` | `9%` | `14%` | How much of a sender's colour a tinted chat bubble takes (`color-mix` with `--surface`); text on it stays above 11:1 | |
| `--name-tint` | `75%` | `55%` | How much of a sender's avatar colour goes into their name (the rest is `--text`), so every avatar colour reads as a name: at least 5.18:1 light, 6.46:1 dark on `--bg` | |

Any other task kind is a grey "Task" face (`--muted`). Claude stays the fox.

Rules:
- Status is never colour alone: every status colour comes with a word ("Needs you", "Failed") or a distinct icon. (`color-not-only`)
- Text on a status fill uses that status's own text colour (`--warn` on `--warn-soft`), never `--muted`.
- `prefers-contrast: more` keeps its block, with `--border-strong: #6f6b63` (light) and `#8f8b82` (dark).

## 2. Typography

System stack, no web font: `-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif`; code `--mono`.

| Token | Size | Use | Line height |
|---|---|---|---|
| `--fs-2xs` | 11px | Key hints, kbd, tiny counts. **On phones (≤720px) the token is 12px** | 1.3 |
| `--fs-xs` | 12px | Meta lines, section labels, badges, timestamps | 1.4 |
| `--fs-sm` | 13px | Secondary text in cards and menus, column titles | 1.45 |
| `--fs-md` | 14px | Desktop body, buttons, desktop fields | 1.45 (prose in chat 1.55) |
| `--fs-lg` | 16px | Phone body and **every field on phone**, dialog titles | 1.5 |
| `--fs-xl` | 20px | Phone screen titles, empty-state headline | 1.3 |
| `--fs-2xl` **new** | 28px | One headline on a full-screen moment: setup's first teammate, and the name on the close-up desk's nameplate (also in "Who joins next?"). Nowhere else in the board, a ticket or a dialog | 1.2 |

Weights: 400 body, 500 labels and menu items, 600 buttons, tabs, section labels, card titles, 700 column titles and the brand only. No other weights (already enforced by `scripts/style-scale.test.ts`).
Rules: numbers that change in place (costs, counts, timers, percentages) use `font-variant-numeric: tabular-nums`. Long ids, paths and URLs wrap with `overflow-wrap: anywhere`. Prose lines stay under about 75 characters on desktop (chat column max-width). Headings use `text-wrap: balance`.

**Cut-off text.** "…" only on a closed row (a step, tool call or live step that opens to more). Anything opened shows its full text, wrapped: long paths and words break with `overflow-wrap: anywhere`, never a sideways scroll. Names and titles people need to tell apart (an extra agent's name) always wrap, never "…". On phone, a row's status, time and counts go on a second line under its name. A closed row whose label is one path keeps the file name and shortens the folders from the front ("Read: …chatux/user-iphone-chat.png", `CutLabel` in `features/chat/ToolRows.tsx`); opening it shows the full path.

## 3. Spacing

4px base. Page and section spacing use the 8-based steps; the two half steps (6, 10) are only for padding and gaps inside a control.

| Token | Value | Use |
|---|---|---|
| `--sp-1` | 2px | Hairline gaps (icon to count) |
| `--sp-2` | 4px | Inside chips, tight icon gaps |
| `--sp-2h` **new** | 6px | Inside controls only (button icon gap, chip padding) |
| `--sp-3` | 8px | Default gap between related items, card list gap |
| `--sp-3h` **new** | 10px | Inside controls only (button and field padding) |
| `--sp-4` | 12px | Card padding, phone page gutter |
| `--sp-5` | 16px | Section gap, dialog padding on phone, desktop page gutter |
| `--sp-6` | 24px | Between groups, dialog padding on desktop |
| `--sp-7` **new** | 32px | Empty states, page-level separation |

Every `padding`, `margin` and `gap` is `0`, `auto`, one of these tokens, or a `calc()`/`max()` of them (with `env(safe-area-inset-*)`, `%` or another token such as `--read-max`). Rules:
- Larger spaces are sums of steps: 40px is `calc(var(--sp-7) + var(--sp-3))`, 48px `calc(var(--sp-7) + var(--sp-5))`, 64px `calc(2 * var(--sp-7))`. This follows the skill's 4px scale (its 40/48/56/64 steps) without adding names nobody uses.
- Negative margins: `calc(-1 * var(--sp-2))`.
- `em` is allowed for prose rhythm in rendered markdown (`.md p { margin: 0.5em 0 }`): it follows the text size, which changes between phone and desktop.
- In `.tsx`, a style number is px, so spacing is a string of tokens: `` paddingLeft: `calc(var(--sp-3) + ${depth} * var(--sp-4))` ``.
- Tree indents step by `--sp-4` per level (`--sp-5` in the family tree).
- Reading widths are tokens too: `--read-max` 1100px (ticket chat, plan), `--thread-max` 760px (quick chat, huddle threads).
- The header plan usage popup is `--usage-pop-w` 452px wide; its two window columns are `--usage-cell-w` 112px each.
- The desktop Alerts bell popover is `--alerts-pop-w` 380px wide and grows to `--alerts-pop-max-h` 70vh before it scrolls inside.
- A run plan's bar (`PlanBar.tsx`) is segmented: one piece per step (dropped steps left out), `--plan-bar-h` 4px high with `--plan-seg-gap` 3px between pieces; `--ok` done, `--info` pulsing for the step on now, `--border` to do; done pieces turn `--muted` once the run is over. Its text alternative is "3 of 7 steps done". On a board card and a Tasks tab row it is compact: at least `--plan-bar-w` 64px, `--plan-seg-w` 8px per step, at most 45% of the row, then the pieces shrink so it never overflows. The full list (`PlanSteps.tsx`) starts each step with a round `--plan-mark` 18px mark (filled `--ok` with a check when done, `--info` dot when on now, dashed when dropped) joined by a 2px line (`--ok` under done steps), with `--fs-2xs` tags "now" (`--info-soft`), "added" (`--accent-soft`) and "left open" (`--warn-soft`).
- A ticket's own steps are its desk's edge (section 9 "The desk") and the list in "At this desk". Task progress stays in Tasks, where each plan button unfolds the steps under its row.
- The live picture of a task's browser tab (`LiveTabCard.tsx`) is `--live-thumb-w` 176px wide on desktop, `--live-thumb-w-sm` 120px on phone, 4:3, cropped from the top.
- Click targets: `--tap` 44px at phone widths (720px and below, whatever the pointer), `--tap-desk` 40px on desktop for controls the ticket names. Small text and row buttons that should keep their look get an invisible `::after`/`::before` band of that size (top bar Inbox and Alerts, connection Edit and Address); a switch and its text sit in one label. Top bar tools (Terminal, Files, Browsers), single-line menu rows and command search rows are 40px on desktop, 44px on phones. On desktop every icon button that sits beside another control (ticket head, panel heads, the floating chat's head, the Files preview, alert ⋯, Outputs Share, the screenshot button) is a real `--tap-desk` square, never an invisible ring, so neighbouring targets can't overlap; a title beside them is cut first.
- The desk: its edge is `--desk-edge` 4px (3px on a card and in a row); the face that sits at it is `--seat` 44px, a visitor `--seat-visit` 28px.
- Photo tiles under a message box are a fixed `--photo-thumb` square with a `--photo-x` ✕ dot in a `--tap` corner.
- Photo thumbnails in the question form are square, at most `--photo-thumb` 72px (`--photo-thumb-sm` 56px in an answered form); in a narrow row they shrink, never under `--tap`, so four always fit on one line.

The 2026-11-15 sweep moved 534 off-scale values (14px, 3px, 5px, 7px, 18px, 9px…) to the nearest step: a tie went up for padding and negative margins (controls never shrink, and a negative margin keeps cancelling its padding) and down for margins and gaps; 1px became 2px, never 0. The other 2,200 on-scale px values became tokens.

## 4. Corners

`--r-sm` 6px (buttons, fields, chips with text, menu items), `--r-md` 10px (cards, columns, dialogs, menus, sheets, composer), `--r-pill` 99px (count badges, filter chips, status pills, switch), `--r-bubble` 18px (chat bubbles; the corner by the face or the sender is `--r-sm`), `50%` circles (avatars, dots). No change.

## 5. Shadows (elevation)

| Token | Use |
|---|---|
| none | Columns, done cards, anything inside a dialog |
| `--shadow-sm` | Resting cards, switch thumb |
| `--shadow-pop` | Menus, popovers, toasts, dragged card, key hints |
| `--shadow-panel` | Dialogs, ticket panel, the floating panel, phone sheets |

Ring and edge bars (no blur) are not elevation and stay allowed. No change to values.

## 6. Icons

One set: the line icons in `web/src/components/icons.tsx` (1.75px stroke, round caps). Sizes: 12 (inline in meta text), 14 (menus, buttons with text), 16 (icon-only buttons on desktop), 20 (phone bottom nav, phone top bar). No emoji as icons in controls or labels (the "✦" in "Say it simpler" and "↻ Refresh", "✉" Messages row, etc. become SVG icons). An icon next to visible text gets `aria-hidden`; an icon-only button gets `aria-label` and, if it toggles, `aria-pressed` or `aria-expanded`.

## 7. Motion

| Token **new** | Value | Use |
|---|---|---|
| `--dur-fast` | 120ms | Hover, press, colour changes, exits |
| `--dur-base` | 180ms | Menus, popovers, tab underline, chip state |
| `--dur-slow` | 240ms | Dialogs, sheets, ticket panel enter |
| `--ease-out` | `cubic-bezier(0.2, 0.8, 0.2, 1)` | Things arriving |
| `--ease-in` | `cubic-bezier(0.4, 0, 1, 1)` | Things leaving (exit at about 70% of enter) |
| `--dur-arrive` | 420ms | Someone sitting down at the close-up desk, or leaning back to rest |
| `--ease-pop` | `cubic-bezier(0.3, 1.45, 0.5, 1)` | The same, and a face lifting under the pointer: a small overshoot. Only for faces, never for panels or menus |
| `--dur-ship-hold` | 560ms | Shipping moment: how long the "Shipped" stamp shows before the card flies into Done |
| `--dur-ship-fly` | 480ms | Shipping moment: the card's flight into Done (shrinks and fades, `--ease-in` curve) |
| `--dur-ship-burst` | 900ms | Shipping moment: one spark's life |

Every transition and one-off animation up to 300ms uses these (≤145ms fast, ≤200ms base, up to 300ms slow; `ease`/`ease-out` became `--ease-out`, `ease-in` `--ease-in`). Loops (`infinite`), longer effects (the 400ms finish flash, the 1.5s arrival ring, 2s attention flash) and `linear` keep their own timing. JS timers that wait for a CSS animation match its token (`PANEL_LEAVE_MS` 120 = `--dur-fast`, `LEAVE_MS` 180 = `--dur-base`).
Rules: animate only `transform` and `opacity` (no width, height, top, left). Every animation shows a cause (arrived, opened, moved). Loops (spinners, "working" pulses) are the only infinite animations. Reduced motion: keep the global `@media (prefers-reduced-motion: reduce)` rule in `styles.css` (`*, *::before, *::after` durations to 0.001ms, `scroll-behavior: auto`) and its still versions of each loop. Every new loop adds its still version there. JS motion must check it too: `scrollTo({ behavior: "smooth" })` and `scrollIntoView` use `"auto"` when `prefers-reduced-motion: reduce` matches (the global CSS rule doesn't reach them). The 13 small per-component reduced-motion rules elsewhere are now redundant and can go.

## 8. Layers (z-index)

The draft's proposal (modal 80, toast 100) didn't match the real stacking: menus inside dialogs sit at 80 above dialogs at 50, and toasts at 120. The live scale keeps today's order:

| Token | Value | Use |
|---|---|---|
| `--z-raised` | 1 | Sticky heads and footers inside a scroller |
| `--z-badge` | 30 | Key hint badges over nearby controls (under panels and dialogs) |
| `--z-panel` | 40 | Ticket panel and its scrim; task sheet and Messages screen are `calc(var(--z-panel) + 5/6/8)` |
| `--z-side-panel` | 42 | The floating panel (Team, Terminal, Files) over the board and beside the ticket panel, above its scrim |
| `--z-ai-float` | 44 | The floating faces and their chat window: above the board, the floating panel and the ticket panel, below dialogs, menus and toasts |
| `--z-ship` | 45 | Shipping moment: the flying card, its sparks and the "Feature landed" banner (over the board and ticket panel, under dialogs) |
| `--z-modal` | 50 | Dialogs (`.overlay`) |
| `--z-sheet` | 60 | Phone More sheet, key hints bar |
| `--z-menu` | 80 | Dropdowns, popovers, menus (they open inside dialogs) |
| `--z-confirm` | 90 | Confirm over a dialog, mention picker |
| `--z-float` | 100 | Fixed popovers placed by JS; the phone menu sheet is `calc(var(--z-float) + 10)` |
| `--z-toast` | 120 | Toasts |
| `--z-tip` | 200 | Tooltips |

Small numbers (0 to 7) only order parts inside one component (a resize handle over its panel) and stay raw. `bun run test` rejects any other raw `z-index` in `styles.css` (10 or more must be a `--z-*` token).

## 9. Components

**Buttons.** Variants: primary (filled `--accent-strong`, one per screen or dialog), default (surface, `--border-strong` outline), ghost (no border), danger (filled `--err`, only inside the confirm step), ghost-danger (red text, the trigger). Height 32px desktop, 44px phone. States: hover fill `--surface-2` (primary: brightness 1.06), pressed fill one step darker plus no layout change, focus = the shared ring, disabled = opacity 0.5 with `disabled` attribute and `cursor: not-allowed`, loading = label stays, spinner replaces the icon, button disabled. Icon-only buttons: 28px visual on desktop with a 32px hit area, 44px on phone.

**Cards.** `--surface`, `--border`, `--r-md`, `--shadow-sm`, padding 12px, gap 8px between cards. Title `--fs-md`/600 (phone `--fs-lg`). The desk's line under the title (section "The desk"), then one meta line in `--fs-xs` `--muted`. Status edge: 3px left bar in the status colour plus a word in the meta line. Hover: border mixes 45% accent. Done: `--surface-2`, no shadow. Whole card is the tap target; controls inside it are at least 32px (desktop) / 44px (phone) and are reachable with Tab after the card (existing roving tabindex). Drag has a keyboard and tap alternative (M = Move, and "Move to…" in the card menu).

**Columns.** `--surface-2` on `--bg`, `--r-md`, no shadow, header 40px with title `--fs-sm`/700 and count badge. Collapsed column 42px wide (desktop), with the title written vertically and its count. Controls in the header are always visible on touch (no hover-only reveal). Empty column: one short muted line that says what lands there.

**Top bar.** `--surface` with a `--border` bottom line. Desktop: brand, board picker, status pill, spacer, "needs you", the Alerts bell, the panel icons, New ticket (primary), More. Phone: brand, board picker, the Alerts bell, search, New ticket; everything else in More. Status pill is a button, so it is 32px tall on desktop.

**Panel icons and the floating panel** (`app/PanelButtons.tsx`, `features/chat/SidePanels.tsx`; 2026-12-16, mockup b of the panels redesign). Desktop top bar, after the Alerts bell and a 1px `--border` line: icon-only buttons Team, Terminal, Files, then Browsers, 32px like the bell, borderless, `--muted` icons at 16px, `--surface-2` on hover, `--accent-soft` with `--accent-text` while its panel is open (`aria-pressed`). Hover or focus shows a tip under the icon after `--dur-base` (`--text` on `--surface`, `--fs-xs`/600, `--r-sm`, `--z-tip`) with the name and its key in a `kbd` (Team T, Terminal Ctrl+`, Files F). Team carries its live huddle count as an `--ok` badge (16px, `--r-pill`, 2px `--surface` ring; a dot in `--accent-strong` for new lessons alone) and its name says the count. One panel shows at a time: another icon swaps it, its own icon, its ✕ or Esc closes it. The panel floats over the board on the right (`--z-side-panel`, `--surface`, `--border` left edge, `--shadow-panel`, no scrim: the board keeps its full width and stays clickable), just left of the ticket panel when one is open; header 44px (name `--fs-md`/600, where it works in `--muted` `--fs-xs`, ⋯, ✕ as 32px icon buttons); its left edge drags its width (320 to 900px, saved per board), and it starts closed on each page load. Closing or switching stops nothing (each panel stays mounted, hidden). The app root carries `--right-cover`, the px of the window's right edge the ticket panel and this panel cover, for things floating at the bottom right. Phone: no icons; Team, Terminal and Files open from More, one at a time, full screen.

**Alerts bell** (`AlertsBell.tsx`). An icon button with a `--border` outline: 32px on desktop (like More), 44px on phone. With 0 urgent alerts it is a plain `--muted` bell; while some wait, the outline and icon turn `--err` and a count badge sits on the top-right corner (18px tall, `--r-pill`, `--err` fill, `--surface` text in `--fs-2xs`/700, a 2px `--surface` ring). Its name says the count ("Alerts, 2 waiting"); the badge is `aria-hidden`. On desktop a click toggles a popover (`role=dialog`, `aria-expanded` on the bell) right-aligned under it: `--alerts-pop-w`, max `--alerts-pop-max-h` scrolling inside, `--surface`, `--border`, `--r-md`, `--shadow-pop`. Head "Alerts" (`--fs-md`/600) with "N waiting on you" in `--muted` `--fs-xs`; then the waiting alert cards as flat rows split by `--border` lines (actions under the text); or the "Nothing urgent waits on you" empty state; footer "See all alerts, handled ones too ›" in `--accent-text` to the Alerts page. A click outside or Esc closes it and focus returns to the bell; Open ticket, Details and the footer close it after they move; Got it keeps it open. The bell is `--surface-2` (`--err-soft` while ringing) while open.

**Alerts page** (`#/~messages`, `features/chat/Alerts.tsx`). One column (the shared 680px messages column), no tabs: the status line with the face and name of the teammate that watches, "Waiting on you · N", the "Get told on this phone" offer (phone only, while phone alerts are off), "Handled · last 7 days", then a `--fs-xs` `--muted` footer. Section heads `--fs-xs`/600 uppercase `--muted`. A waiting card is a Card with a 3px `--err` left edge: a round `--err-soft` "!" mark, the full alert text (`--fs-md`/600 desktop, `--fs-lg` phone, wraps, never clipped), one meta line `--fs-sm` `--muted` with "waiting 46 min" in `--err`/600 (a word, not only colour). Buttons: Open ticket (the one primary), Got it, and a ⋯ menu (Not urgent, Details; a bottom sheet on phone). Desktop: buttons on the card's right at 32px. Phone: buttons on their own row under the text, 44px, Open ticket fills the row. Practice alerts carry a `b-urgent` "Practice" badge and Got it becomes the primary. Handled rows: a 20px `--ok-soft` tick, the text `--fs-md`, then "You tapped Got it · Fri 15:31" in `--fs-xs` `--muted`; the whole row (at least 44px) opens the ticket. Empty: a 44px `--ok-soft` tick, headline `--fs-xl`/600, one muted line.

**"Since you left" window** (`features/recap/RecapDialog.tsx`). A `Modal.tsx` dialog (centred on desktop, the bottom sheet on phone) shown once when the user comes back after more than an hour away. Title, then one `--fs-sm` `--muted` line ("3 h 12 min ago · 7 tickets moved on 3 boards"). Groups in this order, each headed by an 8px dot, the `--fs-xs`/600 uppercase `--muted` label and a `--text` count: Needs you (`--warn` dot), Finished (`--ok`), Still working (`--info`). A row is one button (at least `--tap` tall): an optional board tag (`--surface-2` pill, `--fs-2xs`, only when rows come from 2+ boards), the title `--fs-md`/600 (`--fs-lg` on phone, wraps), one `--muted` `--fs-sm` line (red `--err` for failed or blocked; two lines on phone). Right side: a small primary Answer/Review/Open for Needs you, a small ghost Open for Finished, the tabular elapsed time for Still working. "and N more" after about 30 rows. The list scrolls; the footer with Got it (default button, full width on phone) stays put.

**Sent line comments** (`features/files/Changes.tsx`). A comment sent to Claude stays under the line whose code it was written on (the nearest line with that code once Claude moves lines; else in the "no longer in this diff" list) as a `.cbox` with a `badge` first in its `--fs-xs` head: "Waiting for Claude" `--info` on `--info-soft` while the ticket works, "Fixed" `--ok` on `--ok-soft`, "Open" or "No answer" `--warn` on `--warn-soft`; then the text, Claude's note in `--fs-sm` ("Claude:" 600), and small ghost buttons Mark fixed / Reopen and Remove (`--tap` on phone). Fixed boxes sit on `--surface-2`. A second tray row above the draft tray: "3 sent comments: 2 fixed, 1 open" (`role="status"`), Clear fixed, and "Send N open again" (primary unless drafts wait; hidden while the ticket works).

**Tabs.** Text tabs, `--fs-md`/600, `--muted` until active; active = `--text` plus a 2px `--accent` underline. Counts sit in a `--surface-2` pill. Height 40px desktop, 44px phone. Use `role="tablist"` / `tab` / `aria-selected`; arrow keys move between tabs.

**Ticket header** (`TicketDrawer.tsx`). The face opens At this desk. One line for the title with a down chevron, then the teammate and one quiet `--fs-sm` task count while tasks run. Requests for action take priority. Desktop keeps the quick column picker and cost alongside status. The title opens the left sidebar on desktop or the `TicketSheet` modal on phone. The full title wraps beside Rename. Column reveals the available choices with their hints and the current selection. At this desk opens the same desk as the face. The description comes above tags, work details and other controls. The desktop divider resizes the title and description together. Phone rows use `--tap` targets and the sheet scrolls above the keyboard.
**Ticket tabs** use one rounded `--surface-2` strip with a raised `--surface` selection, `--shadow-sm` and `--accent-text`. Keep counts, alerts and activity dots. Size by label on desktop and share spare space on phones. Give each control a 44px target. Scroll only the strip, show arrows at edges with more tabs and reveal the selected tab on navigation or resize.

**Tap feedback.** On interactive controls in the UI and mockups, suppress the browser’s blue flash with `-webkit-tap-highlight-color: transparent` when providing custom pressed feedback. Always provide a visible `:focus-visible` ring for keyboard users.

**Chat.** Prose `--fs-md` desktop / `--fs-lg` phone, line height 1.55, max line about 75 characters. Familiar chat app look: Claude's replies are `--them-bubble` bubbles (1px `--border`, `--r-bubble`, padding 8px 12px, as wide as the text) on `--chat-bg`; the user's own are filled `--me-bubble` with `--on-me-bubble` text on the right. Claude's face (28px desktop, 24px phone) sits at the bottom of each group, like a group chat; the name line "Claude · 3m ago" heads the group. Board events are small centred pills. While Claude works its newest row is the typing bubble (`LiveLine`: three soft accent dots, the plain action, the muted step and time) with the face's ring turning; when the run ends it becomes the "✓ Did N steps" line in the same place: one thin `--muted` line, no fill (`--surface-2` on hover, `--r-md`), 32px tall with a 44px tap area on phone, failed count in `--err`. Each step group stays where it happened, between the replies of its turn (steps with no message between them make one line); 8px (`--sp-3`) separate the last steps line from the live row under it. Under the user's messages: "Queued" while Claude hasn't taken them, "✓ Seen by Claude" under the newest once it has. Dots and ring stay still with reduced motion. Actions under a reply (Copy, Say it simpler) are always visible on touch and visible on hover or focus on desktop. Each step group folds into one "Did N steps" row. Background tasks the run started show as one folded bar above the message box (`BackgroundBar`, `.bg-bar`): `--surface`, 1px `--border`, `--r-md`, at least `--tap` tall; spinner, "2 background tasks running" (600), the longest running time (`--muted`, tabular) and a chevron; it has `aria-expanded` and the shared focus ring. Opened, one line per task with its timer (commands in `--mono` `--fs-xs`, cut with "…") and the note "<name> carries on by itself when they finish." It stays while the AI answers a new message and goes when the tasks or the run end. Streaming text sits in an `aria-live="polite"` region that announces when a reply finishes, not every token. A code block in the user's bubble keeps the chat's code card (`--bg` with `--text`), so it reads in both themes.

**Task results and other senders in the chat** (`ResultCardView.tsx`). One expandable row per success with a clear face, author when known, role icon beside the role in `--agent-*`, time and a checked summary or title. Use two lines for one result and one per task when grouped, with `--border` dividers. Opening shows the title, summary, metadata, Report when available, Open task and any matched board update. Problems and questions stay in separate red or amber turns, open when newer than the user's last message. Messages from another ticket or an automation keep their letter face, and their bubble takes the sender's avatar colour at `--agent-tint`, the name at `--name-tint`, then "· another ticket" / "· automation" and the time; a queued one keeps its dashed edge.

**Try this** (`Card.tsx` `.card-try`, `features/chat/TryItCard.tsx`). A run that changed files names one thing the user can try that behaves differently now. Card: one `--fs-xs` line under the last message (two lines at most, cut), "Try this:" in `--accent-text`/600 then the text in `--text`; when the run named nothing, the whole line is `--warn`/600 ("No way to try this given. Check the work before you rely on it."). Hidden while the ticket works and in Backlog and Done, like the preview. Chat: a box placed by time after the run's last reply, `--accent-soft` fill, `--r-md`, padding 10px 12px, `--fs-sm`; title "Try this" `--accent-text`/600 over the text in `--text`; the warning is `--warn-soft` with the title "Nothing to try" in `--warn`. No buttons, nothing to tap.

**Ideas Claude didn't act on** (`features/ideas/`). Changes a run left alone because the ticket didn't ask for them. Card: a chip in the meta row, "N ideas" with the bulb icon, `--accent-soft` fill and `--accent-text` (the same button and touch area as "Same files", not amber: nothing is wrong); a click opens the same popover (bottom sheet on phone) listing the open ideas. Chat: a box placed by time after the run's reply, `--surface` with a `--border` line, `--r-md`, padding 10px 12px; title with the bulb in `--accent-text`/600. Each idea: title 600 `--text`, why in `--muted`, both `--fs-sm`, then `.btn primary small` "Make a ticket" (a Backlog ticket at once) and `.btn ghost small` "Dismiss"; on phone both fill the row at `--tap`. Answered ideas stay in the chat with a muted line ("Made into a Backlog ticket" with Open, or "Dismissed") and leave the chip's count.

**Shape check** (`features/chat/ShapeCard.tsx`, `.shape-*`; card chip in `Card.tsx`). A ticket with the shape check on (the ticket menu's "Shape check: show me the rough version first", on standalone tickets and on main tickets with no tasks yet, where a muted hint says "when Claude does it in one go") stops after a rough version. Chat: a `.run-card` with a `--warn` edge placed by time after the run's reply: "Shape check" (600) over a `--fs-xs` `--muted` line, then "Files (N)" as a `--fs-xs` `--muted`/600 label over the file list (path in `--mono`, lines on the right in `--muted` tabular figures; more than 5 fold under a ghost "Show all N"), "Data" over the run's note in `--fs-sm` `--text` (line breaks kept), and screenshot thumbnails (160x100, `--r-sm`, `--border`, cover) that open the Outputs tab. While it waits (the newest check, no run going, nothing typed since): a primary "Shape is right, finish it" and a one-row box "What should change?" with Send (Enter sends on desktop). Phone: the button fills its row at `--tap`, the box and Send stack full width, the box text is `--fs-lg`, two thumbnails per row. Once answered, the actions go and the line says "Rough version, answered below." Card: a `.pill.warn` "Shape check" in the meta row while the check waits (hidden while working and in Backlog and Done).

**Run card in the chat** (`RunUndoCard.tsx`). At the end of a run that edited a folder without version history in place: a Card (`--surface`, `--border`, `--r-md`, padding 12px, gap 8px) placed by time after the run's last reply. Head row: "Run finished" (600) over one `--fs-xs` `--muted` meta line ("3 min · ≈ 0.8% of 5-hour window · 4 files changed"), and on the right one plain `.btn` "Undo this run" (40px desktop; on phone it fills its own row at `--tap`). Then the file list in `--fs-xs`: the change word (`changed`, `added`, `deleted`) in `--muted` in a 64px column, the path in `--mono`, wrapping; more than 6 files fold under a ghost "Show all N". The confirmation is a `Modal.tsx` (a bottom sheet on phone, buttons stacked full width with the primary on top). After an undo a note box (`--r-sm`, `--fs-sm`, `--text`): `--ok-soft` when every file went back, `--warn-soft` naming the kept files in bold with why; the button becomes "Redo" once. A pruned run shows a muted "Too old to undo" line instead of the button; runs that overlapped another ticket's run carry a `--warn-soft` line saying the list may hold its changes. A run with no copy is one muted line. Plain words only (no "snapshot", "clone", "git").

**Message box** (`Chat.tsx`, `QuickChat.tsx`, `ComposerStrip.tsx`). Label "Message Claude", Enter sends on desktop, Enter is a new line on phone, IME composition never sends; it grows to about 40% of the screen. Desktop: 2 rows inside a `--r-bubble` box, then a row with Attach on the left, the context ring, the key hints and the round button on the right. Phone: one full-width row with square ends: a round 44px + (photo, file, snippet, skill) left of the 16px text field, the context ring from 80%, the round button on the right. One round button (`SendOrStop`): Send (an accent circle with an up arrow, grey and disabled while empty) as soon as there is text; while Claude works and the box is empty it is a soft Stop (`--err-soft` circle, `--err` square, not a filled alarm). Stop ignores taps for 800ms after it takes Send's place, so a double tap on Send doesn't stop the run; opening a running ticket doesn't start that guard. Above the box, at most one strip, as wide as the box:
- Docked fox row: while Claude works and the typing bubble is scrolled out of view, a 44px `--them-bubble` pill (`--r-pill`, `--shadow-sm`) with the face and its ring, the same live line and a down arrow. A tap folds an open step list and goes back to the bubble, so the row goes away. It replaces the jump-down button meanwhile and has no live region of its own (the bubble's line is the one screen readers hear).
- While typing, a row of faces (`FaceRow`) says who gets the message; when that one rests, a `--fs-sm` `--muted` line with a clock says when it reads it. What the chat waits for is on the desk's bar at the top, so there is no amber bar here; quick replies sit under the message they answer.

**Plan usage** (`features/usage/UsagePill.tsx`, `PlanUsage.tsx`, words in `planRows.ts`). Desktop header: the run count pill ("6 working"), then one meter per AI with plan windows, in a `--surface-2` pill track: a 20px `AvatarFace` and the fullest window's % in `--fs-xs`/600 tabular, "Full" at 100%; `--warn` text from 80%, `--err` from 95%. Hover or focus shows a `--text` on `--surface` tooltip (`--r-sm`, `--z-tip`) naming the role and each window. A click opens the popup (`--usage-pop-w`, padding 12px, `--shadow-pop`): head "Plan usage", "Updated N min ago", a refresh icon button; a `--warn-soft` note only when an AI is at its limit; rows for Claude and the other AIs with a 28px face, name 600, plan in `--muted`, chips (`--fs-2xs`/600 pills: Full `--err-soft`, a per-model week from 80% `--warn-soft`), and two `--usage-cell-w` cells (label, % tabular, `.usage-bar`, reset line `--fs-2xs`; a full window reads "Back Sun 02:59" in `--err`; a missing one "–"). Phone: no meters; the More sheet shows the same list with rows stacked (face, name and chips, then the cells side by side), and the More tab dot lights when an AI is at its limit. In dark mode every face here (header meters, popup and phone rows) sits on a `--muted` circle 2px (`--sp-1`) wider than the face, so the black tiles of Codex's owl and Grok's cat stand out from the dark header; light mode has none. Reset words: "00:29 · in 1h 29m" within a day, "Sun 23:00" within 7 days, "Sat 19 Dec 04:03" within 14, "8 Jan 11:17" beyond.

**Live picture of a task's browser tab** (`features/ticket/LiveTabCard.tsx`, `.live-tab*`). While the ticket's run works in a tab of a board browser, a card sits at the top of the chat (under the run plan line), desktop and phone alike: a 4:3 picture on the left (`--live-thumb-w`, `--live-thumb-w-sm` on phone; `--border-strong` edge, `--r-sm`, `cursor: zoom-in`, opacity on press), and on the right "Browser: <name>" (600), the page address in `--muted` (at most two lines, full address in the tooltip; a page the task wrote itself reads "A page the task made itself"), and "● live · 4 s ago" in `--ok` with the word, never the colour alone (after three missed refreshes it turns `--muted` "last picture N s ago"). Desktop adds "· refreshes every 3 s while this is open". An Enlarge button (`.btn sm`, 44px on phone) and a tap on the picture open a `Modal` (bottom sheet on phone, 760px dialog on desktop): the picture contained on a `--term-bg` stage, then the live line and "Refreshes every N s while this is open". A failed refresh keeps the last picture with "No new picture: …" in `--warn`; an empty tab says "The task's tab is empty right now." Pictures come every 3 s on desktop and 5 s on phone, only while the ticket is open, its run is going and the page is visible; with no tab the card is gone.

**AI badge and paused face** (`features/avatar/AiBadge.tsx`, `AvatarFace.tsx`, 2026-12-16). A teammate's face can carry the AI it runs on as a badge at its bottom left (the mood badge keeps the bottom right): that AI's own flat face as the avatar editor shows it now, so it follows the user's edits; `aiBadgeSize` makes it about 42% of the face, never under 12px (phone list rows) or over 40px (big editor face); a 2px `--surface` ring round it (`--av-ai-ring` where the face sits on another surface); `title` "Runs on Codex"; callers still say the AI in words. Paused (a teammate waiting for its AI): the idle animal and tile greyed (saturation 0.15, opacity .6, no motion beyond idle) with a clock in the corner badge on `--warn`, hands `--on-warn`; from 24px up like every corner badge. The avatar editor's animal grid marks animals an AI wears with a `--fs-2xs` `--muted` line ("Codex uses this"); they stay pickable.

**Photos in the question form** (`features/ticket/QuestionPhotos.tsx`, `.qphotos`, `.qthumb`, `.photo-*`). A question with `images` shows up to 4 square thumbnails between the question and Details: at most `--photo-thumb` (72px; `--photo-thumb-sm` 56px in the answered card), sharing the row and shrinking down to `--tap` (44px) so four always fit on one line (a phone's chat row is about 290px), gap 8px, `--r-sm`, `--border` edge (`--border-strong` on hover), `--surface-2` behind, cover crop, `cursor: zoom-in`. More than 4: the 4th carries "+N" (`--fs-lg`/600 `--on-color` on 50% `--shade`). A photo that won't load: a 20px `ImageIcon` in `--muted` on `--surface-2`, label "(couldn't load)". A tap opens the viewer, a `Modal` titled "Photo 2 of 6" (bottom sheet at full height on phone, 1200px wide on desktop): the photo contained on a `--term-bg` stage (70vh on desktop), round 44px previous / next buttons on its sides (`--term-bg` at 72% with a faint `--term-text` ring, so they read on light and dark photos; wrap round at both ends; ← → and a sideways swipe do the same), then "Open original" (ghost button with `ExternalIcon`, a new tab; full width at `--tap` on phone). A broken photo in the viewer says "This photo couldn't be loaded." in `--term-muted`. Esc, ×, Back or a swipe down closes it and the form keeps its picks. No `images`: nothing changes.

**Photos under a message box** (`components/AttachmentChips.tsx`, `.draft-photo`, `.draft-thumb`, `.draft-photo-x`; viewer `components/PhotoViewer.tsx`). Every box that takes photos (ticket chat, quick chat, new ticket, description editor, bug report) shows each `![image](/api/attachments/…)` line as a square `--photo-thumb` (72px) tile, `--r-md`, in the same row as the file chips and in the order the lines appear (the lines stay in the text). A tap opens the shared photo viewer (as in the question form) on that photo, stepping through the box's photos; focus goes back to the tile. The ✕ sits on the top-right corner: a `--tap` square to touch, drawn as a `--photo-x` (22px) dot of 72% `--shade` with an `--on-color` ✕ and a faint ring. While a photo uploads its tile shows a dimmed `ImageIcon` and the moving `.file-bar`, and its ✕ cancels the upload. A sent photo in the chat history (`img.attachment`) opens the same viewer with that message's photos; Cmd/Ctrl-click still opens it in a new tab.

**Dialogs.** Always `Modal.tsx`: `role="dialog"`, `aria-modal`, labelled by its title, focus moves in on open and back to the trigger on close, Escape and a visible Close button close it, `--scrim` behind. Desktop: centred, `--r-md`, `--shadow-panel`, max width 560px (wide 760px), padding 24px. Phone: bottom sheet with grip, swipe down to close, full height for forms, safe-area padding at the bottom, the action bar sticks above the keyboard. One primary action, at the bottom right (desktop) or full width at the bottom (phone). Closing a dialog with typed but unsaved text asks first or keeps the draft.

**Forms.** Every field has a visible label (placeholder is only an example). Field height 32px desktop / 44px phone, `--fs-md` desktop / `--fs-lg` phone, `--border-strong` outline, focus = 2px `--accent` ring (border plus 1px shadow, as today). Helper text below in `--fs-xs` `--muted`. Errors under the field in `--err` with what to do, linked by `aria-describedby`, field gets `aria-invalid`. Validate on blur or submit, not per keystroke. Required fields are marked. Use the right `type`, `inputmode` and `autocomplete`.

**Menus.** `--surface`, `--r-md`, `--shadow-pop`, padding 4px. Items 32px desktop / 48px phone, icon 14px plus label `--fs-md`/500. A hint (what the row does, its current value, or why it is greyed out: "Wait until Claude is done") is a grey second line under the label (`.menu-sub`: `--muted`, `--fs-2xs`, `--fs-sm` in the phone sheet), so a label never wraps because of its hint; a hint that warns ("Not saved", a value it can't read) is `--err` and `role="status"`. Only keyboard shortcuts (`.menu-key`) and copyable values (`.menu-value`, `--mono`) stay right-aligned. Long menus group their rows under `.menu-heading` titles (sentence case, `--muted`) instead of separators, and rarely used rows fold under one row with a chevron (`aria-expanded`); folded rows are unmounted, so ↑↓ skip them. Fields in a menu use 16px text in the phone sheet. Destructive items at the bottom, alone after a separator, in `--err`. Arrow keys move, Escape closes and returns focus. On phone menus open as a bottom sheet (`MenuSheet.tsx`).

**Floating chats** (`features/quickchat/FloatingChats.tsx`, `AiPick.tsx`; 2026-12-17, mockups c and e of the panels redesign). Tokens `--ai-face` (52px, a face), `--ai-chat-w` (400px) and `--ai-chat-h` (620px, the chat window), `--ai-chat-big-w` (680px, its bigger size, full height), `--ai-chat-top` (92px, the room kept above the window and the chooser), layer `--z-ai-float`. Computer: a column of round faces at the bottom right, `--sp-5` from the edges and left of `--right-cover` (so they move left of an open panel or ticket panel, `--dur-base`), the first one lowest; each is a teammate's `DeskFace` at 50px (its AI's badge and the resting clock as at a desk), `--surface`, `--border`, `--shadow-pop`, scale 1.06 on hover and 0.96 on press, a 3px `--accent` outline while its window is open, a 14px `--ok` dot with a 2px `--bg` ring for a new reply, its name in a tip to its left (as the panel icons' tip). Hovering or focusing the column shows Edit (28px `--r-pill` chip) above it. Faces that don't fit the window's height fold into a "+N" face (`--surface-2`) that lists the rest. The chat window sits left of the faces (at the edge when none float; narrower when the room there is tight; with under 320px there, as beside a wide ticket panel on a small screen, it opens right of them over the ticket's details column and ends before the ticket's message box, or sits above that box when the column is hidden: it never covers it): `--surface`, `--r-md`, `--shadow-panel`; header with the teammate switch (face 30px, name `--fs-md`/600, chat title or what it does in `--muted` `--fs-xs`), then 40px icon buttons Past chats, New chat (⌘⇧O), ⋯ (Rename, Delete), bigger, minimise (Esc); a `--fs-xs` `--muted` line "Works in the board folder · <board>" with a folder icon; Past chats covers the conversation. Someone who rests or is signed out shows the board's words with until when on `--warn-soft`, with "Try again" (`.btn`) when a reply stopped there. The chooser (computer: a 340px box above the faces, `--z-menu`; phone: a `Modal` sheet) lists the AIs and the board's other teammates (off at first) with a drag handle (pointer drag or ↑ ↓), its face, name and line, and the `input.switch`. Phone: the same faces over the board only (see "Phone faces" in the Orca bento shell); a tap opens the full-screen chat, which has a row of 44px `--r-pill` chips under its top bar (face 32px, name `--fs-md`; the picked one `--accent-soft`/`--accent` border/`--accent-text`, a 10px `--ok` dot for a new reply) ending in an Edit chip.

**Running huddle table** (`features/huddle/HuddleTable.tsx`). Tokens `--seat-w` (140px, a seat), `--felt-h` (76px, the table's felt). Seats are buttons (44px+): face with the AI badge, a pill plate (`--accent-strong` for the head of the table), the model in `--muted`, one status line coloured by tone (`--warn` limit or paused, `--ok` done, `--accent-text` waiting on you, `--muted` asleep). Corner tags: "new" on `--info-soft`/`--info`, "limit" on `--warn-soft`/`--warn`. AI notes in the chat are `--r-md` pills tinted `--warn-soft`, `--ok-soft` or `--info-soft`. The face sheet is a `Modal` (a bottom sheet on a phone) with Saved/Now rows and the why box on the same soft tints.

**Running huddle views** (`features/huddle/HuddleViews.tsx`). Tabs Chat / Table / Threads / Timeline sit in a segmented control on `--surface-2` (selected tab on `--surface` with `--shadow-sm`; full width and 44px on a phone). Above Chat, a slim face row of pills (44px, up to `--strip-pill-w` 220px): face with a `--status-dot` (10px: `--info` working, `--ok` done, `--err` failed, `--accent` waiting on you, `--need-fill` needs a look, `--muted` asleep), handle and one status line; "needs a look" pills on `--warn-soft` with a `--warn` edge, the one speaking on `--accent-soft` with an `--accent` edge. The Table tab narrows seats to `--seat-w-sm` (96px) in a narrow feed. Timeline lanes have a `--lane-label-w` (150px) name column; a dot for what someone wrote is `--tl-dot` (18px, `--accent-strong`, inside a 44px button), a tag is `--tl-dot-sm` (10px, `--info`); dots closer than one tap target fold into one `--tl-dot-many` (24px) dot with their count. The person filter bar sits on `--accent-soft`; the rest of the chat fades to `--dim-opacity` (0.35). A message opened from Threads or Timeline flashes a 2px `--accent` outline.

**Ticket ⋯ menu** (`features/ticket/TicketMenu.tsx`). Grouped cards on a `--surface-2` sheet (desktop popover and phone sheet alike): a row of three quick buttons on `--surface` (Copy ID, Copy branch when there is one, Context); then white `--surface` cards with `--r-md` corners and a small `--muted` `--fs-xs` 600 heading above: "How @name works" (Teammate and model with its value and a chevron, Skip the done check as a `.tm-switch` drawn like `input.switch`, Pause), "Get help" (Call a meeting or Look in on meeting, Let someone else carry on, Invite a guest, Try another direction), and an untitled last card (Move to another board in Backlog, Check PR status now, Delete ticket in `--err`). Rows that open something end in a chevron; rows in a card are split by a `--border` line. Rows that don't apply are left out and a card with none left goes, title included. Each icon sits on a 30px `--r-sm` tile tinted by kind (`--info-soft` help and info, a 14% `--plan` tint for the teammate, `--ok-soft` on and good, `--warn-soft` pause, `--err-soft` delete, `--accent-soft` copies); quick buttons use round 34px tiles. The model and effort show as two `--r-pill` chips under "Teammate and model" (the effort on the `--plan` tint), never cut off. Phone rows are 44px, quick buttons 64px; the sheet scrolls when long.

**Settings windows** (Automations, Connections, Devices, Browsers, Schedules, Squads, Notifications, Board settings). Same frame: title, one-line explanation, list, then detail. Phone: list then detail with a back arrow (the Automations pattern). Empty list: a short sentence on what it is, one example, and the primary action. Loading: skeleton rows the size of real rows, not a spinner in empty space. Errors: inline banner with a Retry.

**Board settings** (`features/settings/BoardSettingsDialog.tsx`, `.bset-*`). The Automations frame (`.auto-modal`, 920px, `min(720px, 84vh)`), title "Board settings" with a muted subtitle (board name · `--mono` folder, Modal `subtitle`). Side list 240px on `--surface`: five sections (General, AI and models, Where tickets work, Checks and limits, claude.ai tools), each a 28px `--surface-2` icon tile, the name (`--fs-sm`/600) and a one-line summary of its current values (`--fs-xs` `--muted`, one line with ellipsis); the open one on `--accent-soft` with `--accent-text`. A `--warn` 8px dot marks a section with unsaved changes; a 16px `--err` circle with "!" marks one with a field to fix. The open section sits on `--bg`: title `--fs-lg`/600, one muted intro line, then groups: an uppercase `--fs-xs` `--muted` heading (with a small `--accent-text` action on the right: Check again, Detect again, Reset to defaults) over a `--surface` box with `--border` and `--r-md`. Rows: label (`--fs-md`/600) and help (`--fs-xs` `--muted`) left, control right; paths, commands and lists go under their label at full width (commands and file paths in `--mono`); number boxes carry their unit in a `--surface-2` cell ("$", "lines", "min", "thousand"). A group that doesn't apply dims to 0.55 with a `--warn` note above it. AI cards: one per AI (name, sign-in badge, plan, a `.badge.plan` "New tickets" tag, a 96px usage bar and line). **Who does tasks** (`TasksGroup.tsx`, `.bset-tasks`): a table with the main ticket's model on a tinted first row, then one row per kind of task: name and what it is, who (a Select with a 24px still `DeskFace` and the @name; "A copy of whoever is at the desk" first, with a copy mark on a `--surface-2` disc), model and effort. A closed box shows what will really run; "Its own" or "Usual" where that depends on who does it, with the likely one as the hint in its menu. A `--warn` line under the name says that the teammate rests or is gone. Footer on `--surface`: "Changes apply from the next run." (`--muted`), "N unsaved changes" or "Fix … in <section>." (`--warn`/600), "Saved. …" (`--ok`/600), Cancel and Save (off until something changes). Phone: full screen, a muted line "These settings are for this board only…", the sections as 64px rows in one `--surface` box with chevrons; a tap opens the section on its own screen with a back arrow (Back and swipe return to the list); switches stay right, other controls go under their label at full width; "Who does tasks" becomes one block per task (name, who, then Model and Effort side by side); the Save bar shows only while something changed, and for 4 s after a save with the `--ok` "Saved. …" line, then hides.

**Ticket ids in text** (`features/chat/ticketChips.ts` in Markdown, `components/TicketText.tsx` for plain lines). Any ticket id standing as a word (not in a link, URL, file path or longer word) is set in `--mono` `--fs-sm` (`.tk-id`; inherits the code font in code), the same before and after the board answers, so nothing jumps. A found id is a link (`a.tk-link`, `--accent-text`, dotted underline 1px offset 3px, solid on hover, a real `#/<board>/<id>` href so Cmd/Ctrl-click opens a tab), followed by `.tk-meta` in `--muted` `--fs-sm`: "(Title)", wrapping anywhere; an id from another board puts that board's name first in a `.tk-board` pill (`--fs-2xs`, 1px `--border`, `--r-pill`, padding 0 `--sp-2h`). In code blocks, quoted drafts and raw tool or job output (run log rows, job Output, previous schedule values: `<TicketText noTitle>`) the title is only in the tooltip (Copy copies what was written); question and result text (`QuestionText`) and helper message pages link like Markdown, but text inside a button (answer options, Inbox rows, Since you left rows, board cards) stays plain so no link nests in a control; a title already next to the id isn't repeated. In the user's orange bubble the link, title and pill take the bubble's text colour. Touch: `--sp-4` vertical padding like file paths. No new tokens.

**Something in use** (a board browser, a device): name who uses it, one line each, "Used now by <task> (<board>)" with the task a link that opens it (a teammate in a huddle or a quick chat is a plain label), then what the user's action does meanwhile. A `.chip`-style tag ("In use by a task") stays for a glance; the lines sit in a `--surface-2` box with `--r-md`.

**Browsers window** (`features/browsers/BrowsersDialog.tsx`, `.bw-*`, 2026-12-13). The Automations frame (`.auto-modal`, side list 260px): one row per board browser (status dot, name with a `--star` star on the default, a `--fs-xs` line "Default · Shared · 2 tasks now" / "One at a time · needs sign-in"), "Your own Chrome" (Claude only · on/off), "Browsers each board uses", then "New browser" at the bottom. A browser's page: the name as an `.auto-name` field and a "Default" `--accent-soft` pill, a status line, section heads in `--fs-xs`/600 uppercase `--muted` (What it is for, Sharing, Signed in to, In the background), the signed-in sites as a `--surface` list with `--ok` "✓ copied from Chrome “Leo”" or `--warn` "Logged out" on the right (under the site on phone), then Open window, Import more logins, Make default, Remove (ghost-danger). Phone: list first, a page with the back bar; action buttons two per row.
**Choice cards** (`.bw-opt`, `BrowserChoice.tsx`, `NewBrowserDialog.tsx`). A radio in a `--surface` card (`--border`, `--r-md`, padding 10px 12px) with a 600 title and a `--fs-xs` `--muted` line; the picked one `--accent` border on `--accent-soft`. Ticks under a card (`.bw-tick`) indent to the card's text. Phone: 44px cards, 22px radios, `--fs-md` text. Used for sharing, logins and the board/ticket/schedule browser choice (Any board browser, Only these, My own Chrome only while the opt-in is on). Two-step dialogs say "Step 1 of 2" in a muted line under the title and keep Cancel/Back and the primary action at the bottom right (full-width halves on phone).

**Remote agents** (`features/settings/RemoteAgents.tsx`, `.ra-*`, under the Cloudflare part of Phone access → Your web address). A section with a `--border` line on top: title `--fs-lg`/600, one muted intro line, a `--warn-soft` box in `--warn` text (an agent with a key runs Claude with full permissions). After Add agent: a `--surface-2` box ("<name> added. Copy the key now; it won't be shown again."), the address and the key each in a `--mono` field on `--surface` with a plain Copy button, and a ghost "Done, hide the key". "Keys" row with the one primary Add agent; each agent is a row: name (600) with a `--ok-soft`/`--ok` pill "Used 4 min ago", a `--fs-sm` `--muted` meta line ("Added today · 12 actions · See log" or "· never used"), and a ghost-danger Revoke on the right that asks in a `ConfirmDialog`. See log opens the log in place under the row (`--surface-2`, `--r-md`): tool, ticket id as a link, time on the right in tabular figures, then "Show older". Phone: buttons and links at `--tap`, form buttons fill the row. While Cloudflare is off, the section is the title and one muted line. "Bearer" appears only in the key's label; elsewhere plain words.

**Board not answering.** A strip under the header (`.banner.down-strip`, `features/offline`), the rest of the page at opacity 0.55. Amber `--warn-soft` with a spinner while the board restarts (shown after a few seconds down, never for a blip); red `--err-soft`/`--err` with Try again after about 5 minutes. Text `--fs-md`, `--fs-lg` on phone, the button 44px on phone. Error toasts are held while it shows, and it replaces the update banner.

**Shipping moment** (`web/src/features/ship/`). A card that reaches Done (a user's move or Claude's) gets a green "Shipped" stamp (check icon and word, `--ship-stamp-h`, tilted 3deg), a burst of about 12 sparks (`--ship-spark`), then shrinks and flies into Done's count (the strip while folded, the Done tab on a phone); the count bumps once and an ok toast says "Shipped: <title>" ("Shipped N tickets" for several). A feature (main ticket) gets "Landed" and the "Feature landed" banner at the top (`--ship-check` check, `--ship-banner-w` wide, title and "N tasks · N days"), three bursts along its top, closes after 7s or with its close button (44px on a phone). Nothing replays on load or reconnect; a hidden tab plays one combined moment when it shows. Reduced motion: no flight, sparks or bump; the stamp and banner only fade in. Other views hear the same moments with `onShip` (shipEvents.ts).

**Normal board and ticket chat.** Use a 28px DeskFace on cards with the name available on hover and to screen readers. The ticket face opens At this desk. Switch sits beside the current teammate. Model and effort opens the same picker. Desktop chat has two text rows above attach, screenshot, a context ring and Send or Stop. Phone uses one row, with the ring from 80%.

**Miniature desk** (`MiniDesk`). The card scene is `--mini-card` (60×39), the open scene `--mini-open` (132×80). At phone width use `--mini-phone` (29vw clamped to 92 to 134px) at 5:3, then `--mini-narrow` (86px) through 380px. Use `--r-md` for clipping. Artwork uses its own SVG paints and drawing units. The seated animal uses the saved baked face. Waiting paws stay still. Sleep (breathing and drifting marks) and work gestures use `--mini-cycle` (4s) staggered per ticket. Steam and live event sequences use `--mini-action` (2s). The card shows only the seated animal, paws, wood, laptop and sky. Visits, reviews and delivered notes belong to the open scene. Motion pauses off screen and in hidden tabs. Reduced motion shows the settled scene.

**The desk** (`features/desk/`, its README lists every part; 2026-12-17). Someone sits behind a desk, seen from three distances. *Close up* (`CloseUpDesk`: setup, a teammate's page, an empty desk): wood, paws, nameplate and the live 3D face, one live at a time, flat while resting, under reduced motion and where 3D can't run. *Across the room* (`DeskStrip`, on top of a ticket): one row with the same round 40px state face as the header above the desk's edge, which is the progress line (`DeskEdge`: done `--ok`, now `--info`, resting `--muted`, needs you `--need-fill`, the rest wood; no steps is plain wood, never an empty bar). Only "needs you" makes it taller. *From the door* (cards, lists): a 24 to 40px face, words, and the thin edge. Faces (`DeskFace`): the baked 3D animal at every size and place (Leo, 2026-12-17; never a live canvas per small face), its still frame on long lists, with one corner mark; resting is the still, greyed animal with a grey clock; the flat animal (posed from 48px, closed eyes while resting) only until the picture is there and where 3D can't run; the AI badge only when its animal differs from the face's. Amber means the user must act, and nothing else. Names are @handles, except on the nameplate. *On a ticket* the bar shows only when the user must act, and never when it only repeats the header's status line ("Needs your answer", a reply, a blocked or proposal label: `stripRepeats` in `deskView.ts`); a bar with a button, a warning, visitors or a meeting stays, and plan progress lives in Tasks. It is one row with at most one button (a phone puts the two "Who carries on?" buttons and their warning under it); its sheets are `Modal.tsx` with `.dk-sheet`: title `--fs-xl` on a phone, the list scrolls, the buttons stay at the bottom (a column of full-width `--tap` buttons on a phone, right-aligned on a desktop with the main one last). *On a card* it is one line: a miniature desk, one word, a `--muted` note, a 3px edge; amber words only when the user must act. *In the chat* what happened at the desk is a centred `--fs-sm` `--muted` line, with Undo in `--accent-text`; a meeting's answer is a card with a numbered list, the finders' faces at the right.

**A teammate joins** (`features/joining/`, `.jn-*`; 2026-12-17, final d). Desktop: the close-up desk on the left, the choices on the right with one primary button at the bottom; phone: the desk on top, the choices under it, the button at the bottom edge. Setup is full screen (`.jn-full`), "Who joins next?" a wide Modal. The face says one line when it changes; another signed-in AI looks in from the right edge and joins only on a tap. The nameplate is the name field: a dashed outline on hover, the `--accent` ring on focus, the reason in `--err` when the name can't be used. Faces and "Good at" are radio groups with the `--accent` outline on `--accent-soft`.

**Who starts at the desk** (`features/board/WhoStarts.tsx`, `.who-*`). New ticket uses the board default and compact FaceRow, with the selected face outlined and checked. The primary action names the teammate. Show an availability note if they cannot start. Keep Ask first and Just do it visible below the faces and both actions on one row.

**Toasts.** Bottom centre above the dock's strip (desktop, `--dock-room`), or under the phone top bar (`--shell-phone`), clear of the bottom nav (phone); they never cover navigation. `role="status"` (`role="alert"` for errors), never takes focus. 4s for info, 8s when there is an Undo, errors stay until closed. Max 3 stacked; info and Undo text is cut to two lines at every width, and while the stack can't fit between the top bar and the dock (or the phone's bottom tabs) every message is cut to one line; if that still can't fit, the oldest hide behind a "+N more" line with their timers stopped, and come back with their full time as newer ones go. Close button 32px / 44px phone.

**Empty and loading states.** Empty: what goes here, why it's empty, one action. Loading under 300ms shows nothing; under 1s a quiet spinner; longer shows skeletons; past 10s says what it is waiting for and offers Retry.

## 10. Phone rules (≤720px, `PHONE_QUERY`)

- Touch targets at least **44x44px**: phone and touch rules use `var(--tap)`, never a typed 40px. Links inside prose get vertical padding so the hit area is 44px tall; small text links and icons (`.link-btn`, `.mini-link`, `.ws-act`, `.info-tip`, chat notes) get an invisible `::after` hit area, 24px on desktop and `--tap` on phone.
- At least 8px between neighbouring targets.
- Every field 16px text (iPhone zooms in below that).
- No sideways scroll at 375-390px; the board stacks its tiles (Need me, In progress, then three count tiles).
- Fixed bars respect `env(safe-area-inset-*)`; scroll content gets padding so nothing hides behind the bottom nav or the message box.
- `100dvh`, never `100vh`.
- Short screens (`max-height: 480px`, a phone or small window on its side): the board column is one scroller on every page. Notices, page titles, tabs and filters scroll away with the content; only the phone bar and a form's Save footer stay pinned (the footer sits on `--phone-nav-h`, the bar's measured height, 0 without a bar).
- Bottom nav: 5 items (Board, Ask, Team, Tools, More), icon plus label, label 12px, active item in `--accent-text` with a filled icon. No floating chat faces on phone: chats open from Ask.
- No hover-only controls: anything revealed on hover on desktop is always shown on phone.
- Phone top bar: board picker, then search, Inbox (count badge, `--badge` red while an urgent alert waits), Alerts bell, New ticket (lime); each 44px, fits at 375px with a long board name.
- Swipe gestures (sheet close, Inbox rows on touch screens) always have a visible button too. Row swipes (`SwipeRow.tsx`): sideways only (`touch-action: pan-y`), act past 110px, spring back below it with `--dur-base`, a coloured layer (`--ok` right, `--warn` left) says what letting go does.
- `touch-action: manipulation` on buttons and cards.

## 11. Accessibility checklist (every change)

- Text 4.5:1, large text (≥18.66px bold or 24px) 3:1, controls and focus ring 3:1, in **both** themes.
- One visible focus ring: `outline: 2px solid var(--accent); outline-offset: 2px`. A component may replace it (fields use border plus 1px shadow) but never remove it with nothing in its place.
- Reduced motion honoured: the global CSS rule plus a still version for each loop, and JS scrolling checks the setting.
- Touch targets 44px on phone, 24px minimum (aim 32px) on desktop.
- Fields 16px on phone.
- Icon-only buttons have `aria-label`; decorative icons `aria-hidden`.
- Live counts and statuses announce as a full phrase ("3 tickets need you") through one `role="status"` region.
- Dialogs trap focus and return it. Drag-and-drop has a keyboard and tap alternative.
- Never convey status by colour alone.

## 12. Token changes from today

| Token | Today | Proposed | Reason |
|---|---|---|---|
| `--muted` (light) | `#6b6862` | `#616169` | Muted text on `--accent-soft` (selected chips, drop column, Planning tint) is 4.47:1, under 4.5. New value is 4.90 and keeps the warm grey. |
| `--border-strong` | none | light `#85858d`, dark `#808088` | Field, select and checkbox outlines use `--border` at 1.33:1; WCAG 1.4.11 asks 3:1 for the edge of a control you must find to use. `--border` stays for dividers and cards. |
| `--scrim`, `--scrim-soft` | 6 raw rgba values (0.16, 0.18, 0.28, 0.35, 0.42, 0.5) | 0.42 / 0.2 light, 0.55 / 0.35 dark | One dimming level per layer type; dark mode today reuses the light rgba, which barely shows on a dark page. |
| `--fs-2xs` on phone | 11px | 12px (phone media query) | Bottom nav labels, badges and tab counts are 11px on a phone; the skill's floor for any readable text is 12px. Desktop keeps 11px for kbd and key hints. |
| `--sp-2h`, `--sp-3h`, `--sp-7` | none (6px, 10px and 32px are typed as numbers) | 6px, 10px, 32px | 6px and 10px are the most used values after 8px (446 and 307 uses); naming them stops new odd values. 32px is needed for empty states. |
| `--dur-fast`, `--dur-base`, `--dur-slow`, `--ease-out`, `--ease-in` | none (about 20 duration/easing pairs) | 120 / 180 / 240ms, two curves | One motion rhythm (`motion-consistency`), exits faster than entries. |
| `--z-*` | 22 raw values | 8 named layers | Stops layer fights (toasts under sheets, hints under dialogs). |
| Phone touch floor | 40px | 44px (`--tap`) | Apple HIG and the skill's `touch-target-size`; the project rule already says "40-44". The token exists; the controls move to it in batch A (A10). |
| Reduced motion in JS | global CSS rule only | JS smooth scrolling checks the setting too | The CSS rule can't stop `scrollTo({ behavior: "smooth" })` (phone column tabs, jump to message). |
| `--accent`, `--accent-strong`, `--accent-text`, status colours, dark tokens, radii, shadows, type scale | as today | no change | All text pairs pass 4.5:1 in both themes; the brand stays. |
| `--paper`, `--on-color`, `--shade`, `--term-*`, `--file-*`, `--thread-max` | raw values in rules | tokens | Found while replacing every raw colour and width (see section 1 and 3). |
| `--plan-bar-w`, `--plan-bar-h`, `--plan-seg-gap`, `--plan-seg-w`, `--plan-mark` | none | 64px, 4px, 3px, 8px, 18px | The run plan's segmented bar, and step marks (2026-12-13, mockup a of the live plan feature; the bar was a 56px fill bar before). |
| `--ship-spark`, `--ship-stamp-h`, `--ship-check`, `--ship-banner-w`, `--dur-ship-*`, `--z-ship` | none | 6px, 24px, 40px, 560px; 560 / 480 / 900ms; 45 | The shipping moment's spark, stamp, banner check and width, its timings and layer (2026-12-14, idea 2 of mockup a in the gamify feature). |
| `--photo-x` | none | 22px | The ✕ dot on a photo tile under a message box; its tap area stays `--tap` (2026-12-15, mockup a of the photo thumbnails ticket). |
| `--desk-top`, `--desk-front`, `--desk-line`, `--need-fill`, `--desk-edge`, `--seat`, `--seat-visit`, `--fs-2xl`, `--dur-arrive`, `--ease-pop` | none | see sections 1, 2, 3 and 7 | The desk every ticket has (2026-12-17, finals d, e and f of the teammates and desks feature). |
| Pinned card palette | about 34 copied hex values | the theme tokens via a second selector | Can't drift from the themes (A22). Its surfaces are now exactly the other theme's (light `#ffffff`, dark `#242320`). |

## 13. Do / Don't

| Do | Don't |
|---|---|
| Use a token for every colour, size, corner, shadow, gap, duration and layer | Type a hex, rgba, px font size, px spacing or z-index in a component |
| Use `--accent-text` for orange text | Use `--accent` as text colour (3.9:1 on white) |
| Put one primary button per screen | Show two filled orange buttons side by side |
| Show actions on touch without hover | Hide the only way to do something behind hover |
| Pair a status colour with a word or icon | Use colour as the only signal |
| Keep focus visible on every control | Write `outline: none` without a replacement ring |
| Use `Modal.tsx` for every dialog | Build a one-off overlay |
| Make phone targets 44px and fields 16px | Shrink a button to fit one more on the row |
| Animate transform and opacity | Animate height, width or top |
| Use plain words ("copy of the folder", "version history") | Show "git", "worktree", "branch" in the UI |
| Cut with "…" only on a closed row; wrap the text once it is opened | Leave an opened row, a name or a title cut off with no way to read it |

## Decided against (skill suggestions not taken)

- **Teal primary `#0D9488` and teal background** from the skill's palette match: the warm neutral and orange pass every contrast check, and the user asked to keep them.
- **Inter as a downloaded web font**: the system font is already crisp on Mac and iPhone and loads instantly; Inter stays only as a fallback name.
- **"Product Demo + Features" landing pattern and GSAP scroll reveal**: this is an app, not a landing page.
- **Removing all shadows (pure flat)**: the three-step shadow scale tells resting cards from menus from dialogs and is cheap; kept.

## Orca bento shell (2026-12-20, replaces Silver)

Orca: deep navy ink (`--text` #121826, dark page #0d1118) on a cool white page, with one lime pop. Status colours are back: amber needs you, blue working, green done, red errors, purple planning counts.

- **Board** (`features/board/Board.tsx`): five tiles on `--bg`, corners `--r-bubble`, a 1px border, no shadow. Need me (amber) and In progress (blue) are tinted with `color-mix(… var(--tile-mix), var(--surface))`; Planning, Backlog and Done are plain `--surface` with only their count coloured. Desktop: three stacks (Need me + Backlog, In progress, Planning + Done) that size to their cards; a tile scrolls inside itself past `min(640px, 72vh)`. With the chat window open the third stack moves under the first two. Phone: Need me and In progress full width, then Planning, Backlog and Done as three count tiles (44px+ buttons) that open their list under the row; the page is the only scroller.
- **Tile head**: big count (`--fs-2xl`, 700, tabular numbers, status colour), name (`--fs-lg`, 700), a short `--muted` hint ("+2 queued", "5 today").
- **Need me** is a view, not a status (`columns.ts needsMe`): every Review card plus every card with attention (Planning questions, failed, stopped, blocked, limit, stalled runs), blocking ones first. Each card has a kind chip on the line under its title and one button (`needMe.ts`: Mark done, Answer questions, See what went wrong…). It takes no drops. A card that leaves by itself leaves a dashed "moved to Planning" trace for 2.5s.
- **Done** shows its count, its 3 newest cards and "See all N"; open, it loads pages of 20. It never loads every Done ticket.
- **Rows**: cards use `--row`, `--r-md`, `--sp-4` padding and `--shadow-sm`: three depth levels only (page, tile, row).
- **Drag**: every tile shows a big dashed label of what a drop does ("Move to Planning · A teammate asks you its questions first"); Need me says "Not a drop spot". Tiles auto-scroll near their edges. M (move) and the phone Move to list still work.
- **Dock** (desktop, `features/dock/Dock.tsx`, prefix `.dock-`): a frosted bar (`--dock-bg`, `--shadow-pop`) at the bottom centre: Board (with the red `--badge` Need-me count), Schedules, Team, Memory, Board settings, a separator, then New ticket in `--lime`. Tiles are `--dock-tile` (48px) with soft gradients (`--dock-*-a`/`-b`, about 15% less saturated than the mockup) and `--on-lime` ink icons (5.6:1 or more on every stop). The selected place gets a lime dot with an ink edge. Hover lifts 4px; reduced motion turns it off. Everything under the top bar ends `--dock-room` above the bottom, and the open chat window sits above that strip (`--chat-floor`), so the dock, the faces and the chat never cover a tile.
- **Top bar** (desktop): logo and "ckanban", board picker, status pill, search, Inbox, Alerts, Terminal, Files, Browsers and ⋯ (Automations, Connections, Notifications, Snippets, Devices, Phone access, theme and the rest). Minimum height `--shell-height` (78px), phone `--shell-phone` (64px).
- **Phone bars** (2026-12-20, below 720px): the top bar holds the board picker, Search, Alerts and New ticket (`--lime`); the bottom bar (`PhoneNav.tsx`) is Board, Inbox (its count badge, red `.urgent` with alerts, and the count spelled out in its name), Team, Tools, More. No Ask tab: a teammate's chat opens from its face.
- **Phone faces**: the floating faces sit at the bottom right of the board only (not over a ticket, a chat, Inbox, Team or another page), `--sp-3` above the bottom bar (`--phone-nav-h`); a tap opens that chat full screen. While anything scrolls they fade to 0 and let taps through (`.ai-stack.scrolling`, `--dur-base`; reduced motion: no fade, just hide and show) and come back 0.5s after it stops. The board ends with `--ai-stack-h` (the faces' measured height) plus `--sp-3` and `--sp-5` of room, so the last card's button (Mark done, Answer questions) always scrolls clear of them.
- The logo is flat: an `--accent-strong` tile with `--on-accent` squares. No gradient logo.

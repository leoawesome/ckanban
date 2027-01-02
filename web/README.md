# web

The board's UI: React + Vite, built with Bun into `web/dist` (`bun run build:web`), which the server serves. `index.html` starts `src/app/main.tsx`; `share.html` is the page of someone a ticket was shared with. `public/` is copied into the build as it is (`sw.js` is the service worker).

## Where things live (`src/`)

Shared: [app](src/app/README.md) (shell, header, shortcuts, ⌘K, live events, `styles.css`), [components](src/components/README.md) (`Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `icons.tsx`...), [hooks](src/hooks/README.md) (`usePhone.ts`...), [lib](src/lib/README.md) (plain helpers, the API client in `lib/api`).

Features (`src/features/<name>/`, each with a README):

| To change | Look in |
| --- | --- |
| The board, cards, drag, New ticket, tags, snippets, Tracking, the setup checklist | `board` |
| The open ticket: drawer, title, details, ⋯ menu, question forms, rewind, who carries on | `ticket` |
| Parents, tasks and a main ticket's plan | `family` |
| A ticket's chat: messages, message box, tool rows, visitors, cards under replies | `chat` |
| The Chat page (one teammate for all boards) | `chatpage` |
| Floating faces and quick chats outside a ticket | `quickchat` |
| Jumping to a found chat message | `chatsearch` |
| Changes and Outputs tabs, file viewer, comments on mockups | `files` |
| Web pages in a board browser, live inside the app | `webview` |
| The Browsers window, devices, sign-in pauses, the terminal | `browsers` |
| Team and Memory pages, teammates, squads | `team` |
| Adding a teammate, the first one at setup | `joining` |
| Faces: 3D animals, moods, the editor | `avatar` |
| Desk pieces: face with state, strip, rows, close-up desk | `desk` |
| Huddles and meetings | `huddle` |
| Schedules, one-time jobs, automations | `schedules` |
| Activity across boards, sent messages and automatic approvals | `activity` |
| Inbox, alerts, notification settings, sounds, phone push | `helper` |
| Board settings, Team → Defaults, New board, phone access, bug reports | `settings` |
| The Connections window, key and connect boxes | `connections` |
| Plan usage, spend, limits, "Continue on ..." | `usage` |
| Dreaming page, "Suggested" on top of Backlog | `dreaming` |
| "Ideas the AI didn't act on" | `ideas` |
| Sharing a ticket: the owner's side / the other person's page | `share` / `sharepage` |
| "Since you left" window | `recap` |
| The "Shipped" moment | `ship` |
| The icon column at the left on a computer | `rail` |
| Strips under the header: update and restart / board not answering / Claude signed out / low disk / Full Disk Access | `update` / `offline` / `claudeSignin` / `disk` / `diskaccess` |

## Every change works on desktop and phone

The board is used on phones as much as on a Mac.
- During design planning, show every option in both phone and desktop layouts. Include a visible size switch or separate previews so the user can compare them without resizing the window.
- Every change must work at phone width (about 390px, touch) and at a desktop width; the breakpoint is `PHONE_QUERY` (720px) in `src/hooks/usePhone.ts`.
- Before it lands, take screenshots at about 390x844 and at a desktop size (e.g. 1280x800) of every screen you changed, in light and dark, and look at them. With a board browser, `browser_take_screenshot` takes both: `size: "phone"` (390x844 with touch), `"desktop"` or any width x height such as `"768x1024"`, and `dark: true` or `false`; don't build a frame or a script for it.
- If a phone screen has a text field, also look at it with the keyboard open: open the practice board with `size: "390x465"`.
- Phone basics: tap targets at least 40-44px, 16px text in fields (no iPhone zoom), no sideways scroll, nothing hidden behind the keyboard. Dialogs use `Modal.tsx`, which already gives the phone sheet, keyboard fit and swipe to close; long settings windows follow the Automations window (list then detail on phone).

## Chat checks

For either chat or a shared part, follow the [screen checklists](screen-checklists.md).

## The practice board

To look at a screen or try a change, start `bun run practice-board <mixed|feature|chat|cards|new|huddle|usage|ais>` in the background: a safe trial board with sample tickets and stand-in AIs. It needs a built page (`bun run build:web`) and gets its own server, so a ticket that changes nothing in `rust/` needs no `cargo build`. It prints its address and removes everything when you stop it. Don't write your own script, and never start a trial server on a real project folder or `~/.claude-kanban`.

## Every change follows the design system

- Use the UI UX Pro Max skill (`ui-ux-pro-max`; in Claude `ui-ux-pro-max:ui-ux-pro-max`) and follow [MASTER.md](../design-system/kanban/MASTER.md). Where `CLAUDE_PLUGIN_ROOT` isn't set (outside Claude), its search script is `scripts/search.py` beside the skill's `SKILL.md`.
- Build from existing components (`Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `.btn`, `.chip`...) and the tokens at the top of `src/app/styles.css`. A new colour, size, spacing, duration or layer needs a token in the system first (`styles.css` and MASTER.md); `bun run test` rejects raw colours and off-token spacing in `styles.css` and inline styles.
- Before landing, run the skill's pre-delivery checklist (`references/pro-rules.md` in the skill).
- Mockups too: start from a screenshot of the real screen, use the app's own colours, spacing and components, and look at the mockup at phone and desktop size before showing it.

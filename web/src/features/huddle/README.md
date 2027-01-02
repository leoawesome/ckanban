# huddle

Huddles (a group of helpers reviewing one ticket): the Huddle tab (`HuddlePanel.tsx`), the start form (`HuddleStart.tsx`, seat rules in `seatText.ts`), its rounds, roster and templates, and the huddle card in the chat.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

## The running huddle's people (`HuddleTable.tsx`, words in `runningSeatText.ts`)
- View tabs above the chat (`HuddleViews.tsx`, data in `huddleViewData.ts`), remembered per huddle for the browser session: Chat (the default), Table, Threads, Timeline. On a phone they fill the width under Chat / People / Findings.
- Chat: one slim row of faces above the log (`FaceStrip`: face with a status dot, handle, one status line; needs a look or speaking tinted; scrolls sideways). Table: the oval (up to 8 seats, the head of the table at its left, the latest words on the felt with a tail toward the speaker) with the whole view to itself; narrower seats in a feed under 600px. Threads: the loaded messages by who tags whom (@all under "Kick-off"). Timeline: a lane per seat, a dot per message written, a small dot per tag. A line, a dot or the latest words on the table open that message in Chat (scrolled to, flashing). On a desktop the Chat tab shows the "for you" count; clicking it again jumps to the next one. Threads and Timeline use only the messages loaded in the log.
- Person filter: the face sheet's "Show only their messages" dims what that seat neither wrote nor was tagged in, under a "Showing only @x" bar with Show all; it clears when the huddle changes.
- Each seat: face with the AI it runs on now (badge), the model, one status line. Needs a look: fallen back, waiting or paused, new from the gallery, waiting on you. Only those show in the "Needs a look" list beside the chat; the full list (mode, stop, restart) folds under "Everyone" on a desktop and stays in People on a phone.
- A tap opens the face sheet (`SeatSheet`, a Modal): Saved against Now, why, Open teammate, Its work, Show only their messages, Message. No AI picker.
- AI notes in the chat (limit, pause, "It reads this at", back on, added from the gallery) are tinted pills with the seat's face; a byline names the AI only while a seat runs on another AI than its saved one. Tap or hover over the budget in the status line for the counts by AI. Only Claude runs count against the budget. The shared page has its own read-only status and topic, without spend details.
- At widths up to 500px, the focused composer and open brief editor fold the huddle controls when the window is short (Android) or the drawer has `kb-open` (iPhone). The log follows the latest message through size changes unless scrolled up. On a sideways phone, scroll the whole tab to reach the box.

## Huddle messages in a ticket's chat (`HuddleDigest.tsx`)
One box per huddle, in the ticket's chat and on the shared page. Waiting and not sent messages: one box per huddle and state (`waitingBoxes` in `huddleText.ts`); Send and Discard go through them one after another and stop at the first error. Read ones: one box while nothing shown in the chat stands between them (`huddleRuns` in `chat/chatTurns.ts`). The state goes to a second line when the box itself is too narrow, so no screen width decides it.

## Meetings
- `api.meetingOptions`, and `progress`, `doing`, `gone`, `waitUntil`, `leftOut` and `result` in `lib/api/types/huddle.ts`, follow contracts/api.md "Huddles: a meeting called from a desk". The Huddle tab also marks a deleted teammate (`DeletedMark`) and a waiting meeting ("starts 16:00").
- `MeetingSheet.tsx` "Call a meeting": one question, a squad or teammates picked by hand, then Start (the likely squad is picked already). With someone resting: "Start with 4" or "Wait for all". Spending limits and own roles stay in the Huddle tab's form (`HuddleStart.tsx`), opened from its last line.
- `LookIn.tsx`: who is in the meeting and what each one is doing. `MeetingResult.tsx`: the answer in the chat. Words and rules: `meetingText.ts`; who is in, and fetching the result: `meetingPeople.ts`.

The page of someone a ticket was shared with shows a huddle to read (`features/sharepage/SharedHuddle.tsx`): `HuddlePanel.tsx` and `HuddleSession.tsx` hide the owner's buttons and session ids inside `LookOnly`.

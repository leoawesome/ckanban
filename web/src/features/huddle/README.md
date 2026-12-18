# huddle

Huddles (a group of helpers reviewing one ticket): the Huddle tab (`HuddlePanel.tsx`), the start form (`HuddleStart.tsx`, seat rules in `seatText.ts`), its rounds, roster and templates, and the huddle card in the chat.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

## The running huddle's people (`HuddleTable.tsx`, words in `runningSeatText.ts`)
- Desktop opens in Chat. Table is a separate view remembered by ckanban.huddleView. It borrows the sidebar below 600px of feed width. The latest post on the table opens that message in Chat.
- Chat keeps faces in roster order and marks the last author. Phones use Chat, People and Finds.
- Each seat: face with the AI it runs on now (badge), the model, one status line. Needs a look: fallen back, waiting or paused, new from the gallery, waiting on you. Only those show in the "Needs a look" list beside the chat; the full list (mode, stop, restart) folds under "Everyone" on a desktop and stays in People on a phone.
- A tap opens the face sheet (`SeatSheet`, a Modal): Saved against Now, why, Open teammate, Its work, Message. No AI picker.
- AI notes in the chat (limit, pause, "It reads this at", back on, added from the gallery) are tinted pills with the seat's face; a byline names the AI only while a seat runs on another AI than its saved one. The bar counts helpers per AI when they differ: Claude against the budget, the others "on your plan".

## Meetings
- `api.meetingOptions`, and `progress`, `doing`, `gone`, `waitUntil`, `leftOut` and `result` in `lib/api/types/huddle.ts`, follow contracts/api.md "Huddles: a meeting called from a desk". The Huddle tab also marks a deleted teammate ("deleted from your team") and a waiting meeting ("starts 16:00").
- `MeetingSheet.tsx` "Call a meeting": one question, a squad or teammates picked by hand, then Start (the likely squad is picked already). With someone resting: "Start with 4" or "Wait for all". Spending limits and own roles stay in the Huddle tab's form (`HuddleStart.tsx`), opened from its last line.
- `LookIn.tsx`: who is in the meeting and what each one is doing. `MeetingResult.tsx`: the answer in the chat. Words and rules: `meetingText.ts`; who is in, and fetching the result: `meetingPeople.ts`.

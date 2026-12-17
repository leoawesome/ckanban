# quickchat

Quick chats with any teammate outside a ticket: floating faces and one pop-up window on computers, the Ask tab with chips on phones. Claude is one face for every Claude account; the board picks the account of each reply.

- `QuickChat.tsx`: `QuickChatPane`, one teammate's chats (the conversation, Past chats, a new chat, the account the last reply ran on, the board's words when it rests). Used by the window and the Ask tab.
- `FloatingChats.tsx`: the computer's faces at the bottom right (left of an open panel), the "+N" fold, the chat window and where it opens, the chooser.
- `AiPick.tsx`: a face (`DeskFace`, with the clock while it rests), the window's teammate switch, the phone's chips, and the chooser (on/off and order).
- `useFloatingAis.ts`: who can float on the open board (`/api/floating-ais?profile=`; the choice is the same for every board and device) and the new-reply dots.
- `floatingAis.ts`: the rules without React (names, lines, resting, order, which faces fit). Face ids are `claude`, `codex`, `gemini`, `grok` or `teammate:<handle>`.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

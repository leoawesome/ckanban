# quickchat

Quick chats with any AI outside a ticket: floating faces and one pop-up window on computers, the Ask tab with AI chips on phones.

- `QuickChat.tsx`: `QuickChatPane`, one AI's chats (the conversation, Past chats, a new chat, moving a chat to another Claude account when its own is out of usage or signed out). Used by the window and the Ask tab.
- `FloatingChats.tsx`: the computer's faces at the bottom right (left of an open panel), the "+N" fold, the chat window and where it opens, the chooser.
- `AiPick.tsx`: an AI's face, the window's AI switch, the phone's chips, and the chooser (on/off and order).
- `useFloatingAis.ts`: the saved list (`/api/floating-ais`, the same for every board and device) and the new-reply dots.
- `floatingAis.ts`: the rules without React (names, order, which faces fit). A chat saved with no `ai` is Claude A's.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

# quickchat

Quick chats with any teammate outside a ticket use floating faces and one pop-up window on computers. On phones, board search → All boards lists Chat with each teammate. With the Chat page on, this line says “new reply” until opened. With it off, Menu → Quick chats opens the Chat with list and replies mark Menu, Quick chats and the teammate. Taps open full-screen chats with Back and a plus menu for photos and files.

- `QuickChat.tsx`: `QuickChatPane`, one teammate's chats (the conversation, Past chats, a new chat, the board's words when it rests). Used by the window and full-screen phone chat. Under the newest answer stand the replies to tap (`chat/QuickReplies.tsx`, as in a ticket); a tap goes to the teammate who wrote that answer, and asks first when that isn't this chat's teammate. A refused message says why in the banner above the box.
- A side question (`chat.side`, asked from a ticket's chat) is one of these chats, with a line on what it knows and "Add to ticket chat" under each answer. In its ticket `QuickChatPane` shows only that chat (`side`), with a small header of its own; from Past chats it opens like any other, headed "Side question" with the ticket's title.
- `accountBlock.ts`: what a refused send says about the plan or sign-in, shared with the Chat page.
- `FloatingChats.tsx`: the computer’s faces at the bottom right (left of an open panel), the "+N" fold, the chat window and where it opens, the chooser.
- `AiPick.tsx`: a face (`DeskFace`, with the clock while it rests), the window's teammate switch, and the chooser (on/off and order).
- `useFloatingAis.ts`: who can float on the open board (`/api/floating-ais?profile=`; the choice is the same for every board and device) and the new-reply dots. Both, and the open window, leave out a teammate's home chat (`botId`): it stands on the Chat page only.
- `floatingAis.ts`: the rules without React (names, lines, resting, order, which faces fit). Face ids are `claude`, `codex`, `gemini`, `grok` or `teammate:<handle>`.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

`QuickChat.tsx` enables dictation through the shared [message box](../chat/README.md). Spoken words go into the draft for review before sending.

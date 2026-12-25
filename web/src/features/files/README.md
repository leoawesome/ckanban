# files

What a run made or changed: the Changes tab, the Outputs tab, file viewers (PDF, code), file cards under replies and the share menu.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

`fileCards.ts` says which files a reply lists (without the AI's own notes and pictures `send_file` already showed), their order and the fold's words; `ChatFiles` in `features/chat/ChatParts.tsx` draws them. Pictures the board's browser took by itself (`isAutoPicture`) sit in one closed group at the end of Outputs. `resultFiles` there also says which files count as results: Outputs puts those in "Reports and recent" and shows the first of them first; working files stay in the list below.

`FileViewer.tsx` is the reader for one file asked for by path: a file named in a text, or Open under a reply (`openReplyFile` in `Chat.tsx`, always the full path, since a bare name is looked up in the project folder first). `open(path, of)` reads a file of task `of`, for a message that task offered. A file of Outputs gets the Share menu there. On a computer it stands left of the ticket when `filePlace` (`app/panelState.ts`) finds room, else it lies over the ticket.

Comments on parts of an HTML page: `MockComments.tsx` has the switch, the editor, the bar and the two hooks (`useFileComments` for Outputs and the reader, sent as one message to the ticket's chat; `useFrameComments` for the question form's pop-up, where the caller keeps them). `mockFrame.ts` is the script put into the sealed page: it goes in as text, so `commentsInFrame` may use nothing from outside itself. `mockParts.ts` (pure) has the messages between the two, the words for a part and the text that is sent. Whatever leaves the page goes through the hook's `leave(go)`, which asks about a half-written comment first. The page is untrusted: `readFrame` takes only the shapes it knows, cut to length, from that one frame, and the page is never told what the user wrote. `commentStore.ts` keeps comments not sent yet in localStorage, per board, ticket and file, puts a deleted one back at its old place (`deleteComment`; `deleteWithUndo` in `MockComments.tsx` has the message), and sends them (one id per message, kept until the board took it); `lib/drafts.ts` drops old ones. Comments on web pages (`features/webview`) use the same store, editor and cards.

Changes, Outputs and the reader also show on the page of someone a ticket was shared with: inside `LookOnly` (`lib/lookOnly.ts`) they have no button that changes something or opens it on the Mac. A new one hides there too.

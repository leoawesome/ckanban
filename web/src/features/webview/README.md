# webview

A web page the user uses in one of the board's browsers: on a ticket, where it can be commented on (the rows in Outputs and the window they open), and on no ticket: beside the chat, on a phone, and for Sign in and Look around. The page itself runs in Chrome on the board's Mac; the window shows pictures of it and sends clicks and keys over a WebSocket (`/api/profiles/:slug/tickets/:id/web`, `/api/board-browsers/:id/web`).

- `WebPages.tsx`: the rows in Outputs (pages the agent had open, pages with unsent comments, "Open another web page", or setting up a browser first).
- `AppBrowser.tsx`: the browser on no ticket. `openInApp` (and `signInInApp`, `openBrowserInApp`) opens Sign in or Look around from anywhere, `InAppHost` in `app/App.tsx` shows it; `ChatBrowser` is the one beside the chat and in the phone's Menu. A visited page of another browser opens in that one, whose name then stands in the address. Nothing opens until the user picks a page. With more than one browser, the row "Open in" under the address (`OpenIn` in `WebWindow.tsx`) says where a new address opens while no page is open: the default one each time, until the user picks another. After a pick Enter opens no page of another browser; its row still does.
- `openInApp.ts` (no React): `openInApp` and its kin, and `openPage`, which opens a link's address beside the chat where a page has a place for it (`placeForPages`, the Chat page), else over the board.
- `VisitedPages.tsx`: the pages visited in every board browser (`api.browserHistory`), under the address while typing and by day while no page is open. Not on a ticket's page or in a sign-in. `addressWords.ts`: an address or words (words go to Google on Enter, unless they name a visited site), and the marked matches.
- `ChromeCover.tsx`: Google's sign-in, which needs the real Chrome window, and what stands here while the page is in that window: it opens here again once the window closed.
- `WebWindow.tsx`: the window (a dialog, or with `pane` a part of the Chat page): address, buttons, one line of news, what stands in the page's place while there is none (`Cover`), the comments' list. `PageView.tsx`: the picture and every click, touch, key and scroll on it. `FieldBox.tsx`: the typing box on a phone and the board's own lists, dates and colours. `QuestionBox.tsx`: a question of the page. `SavedLogins.tsx`: the saved logins at the field (names only) and "Save password?".
- `webSession.ts`: the connection (no React): what the page is like now, `seen` for each picture drawn, and getting back to the same page after a lost connection. `webTalk.ts`: the messages of both sides and the checks on what comes in.
- `useWebComments.tsx`: the held picture, picking parts, the comments and sending them. `webMessage.ts`: the one chat message. `pictures.ts`: the held pictures, kept in this browser (IndexedDB) until their comments are sent or gone, and the numbers drawn on them.

The comments themselves, their editor and cards are those of a mockup (`features/files`: `commentStore`, `mockParts`, `MockComments`).

Rules to keep:
- The page is untrusted. Its words come in only through `readBoard`, show as plain text, and stand in code marks in the message.
- What the user types is never saved or logged. Words in the address go to the board only, and to Google only on Enter or its row, never while typing. The value of a password field never reaches this page: any field that shows dots, or did since the page was opened, also in a frame of the same site or an open shadow root. What a page itself shows in plain letters is in the picture, as for anyone who looks.
- A saved password never gets here: the window hears names and sites, and says which row was picked. The list takes the arrows, and Return only once a row is chosen; Escape closes it before anything else.
- Escape in the page goes to the page; a second one while the note about it stands closes the browser (full screen goes first). Anywhere else in the browser one is enough, and in the chat it is the chat's. F6 goes from the page to the bar.
- A question of the page is answered only by its own buttons: not by Escape, Return, a click beside it or closing the window.
- Comments, rows in Outputs and messages hold the page's `share` address only. The full one may carry a secret: it stays in memory, to get back to the page.
- No picture is asked for while the window or the board is hidden (`seen` waits).
- A retried message must stay the same word for word, or the chat takes it twice (`uploadPictures` remembers the pictures' addresses).

To try it for real, `bun test/fixtures/web-trial.ts` starts a test board with a small shop and a real Chrome with a throwaway profile, and prints the address to open; `test/contract/web-tab-window.test.ts` goes through the whole window with it, `web-tab-passwords.test.ts` through the saved logins. A tab in the background gets no pictures.

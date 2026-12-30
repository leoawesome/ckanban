# share

The user's side of sharing a ticket by link (contracts/api.md "Sharing a ticket"). The page the other people see is in `features/sharepage`.

- `store.ts`: what is shared now on every board (`GET /api/shares`, then `shares.updated`), which sharing window is open, the links this browser made (the board keeps no link, so only that browser can copy it again), and the question before Done. `api.updateTicket` asks `askDone` on every way to Done; a page that shows Done before the board has it asks `maySetDone` first. A board from before sharing (404) shows nothing of all this.
- `ShareButton.tsx` (the ticket's top bar on a computer; its `useTicketShare` also gives a phone the Share row in `ticket/TicketMenu.tsx`), `ShareWindows.tsx` (share, set up, people and link, stop, done, the list), `ShareBar.tsx` (over every page; it sets `data-share-bar` on the page's root, which moves every full-height layer down), `CardShare.tsx` (strip, waiting words and Send on a card), `ShareBanner.tsx` (wants to join, is waiting).
- `useShareChat.tsx` puts people's messages in the ticket's chat; `PersonMessage.tsx` draws them, also on the shared page. A person's text is always `PersonText`: plain words with web links, never Markdown; pictures in their answers to a form are small tiles under the words.
- "Send without asking me" (`auto`) is a switch per person in the People window. Their messages carry `check`: while it is `checking` nothing shows it as waiting (`needsOwner`, applied once in `store.ts`), `ask` shows its reason (`WhyWaits`), or, with `decided` and `wants`, what the message would change of the owner's own decisions ("Change what you decided?" with "Yes, change it" and "Keep mine", which are Send and Skip), `fine` went by itself. A check that ends while the user is changing the message is undone, so the edit counts.
- Pure and tested: `shareText.ts` (every word), `shareRows.ts` (where messages go, which links and files count).
- `useShareActions.ts`: Send, Undo, Skip, and `useMessageList`, a page of messages at a time.

"Make link" copies in the same tap (`copyLater` in `lib/api/request.ts`): an iPhone lets a page copy only then, so the clipboard gets a promise and a Copy button stays when that fails.

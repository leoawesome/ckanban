# browsers

Shared browsers and devices, and the terminal view of the side panel (`TerminalView.tsx`).

- `BrowsersDialog.tsx`: The Browsers window (top bar on a computer; search, All boards, "browsers" on a phone). The board's browsers as a list, then the picked one's page (Sign in and Look around open inside the app, `features/webview`, or with its switch "Show it inside the app" off as Chrome windows; Sign in to a site: tasks wait until that window closes, with a note naming them and I'm signed in; Look around: tasks keep working; a queued window's note with Cancel; its sites, what it is for, sharing, Import more logins, Make default, Remove), your own Chrome (the Claude-only switch) and each board's list (also set from a browser's page: Boards that can use it).
- `signedSites.ts`: the page's Sites rows: Signed in, Ends soon or Signed out per site, and its fix (Copy again from its Chrome profile, or Sign in, which opens the sign-in window at that site).
- `NewBrowserDialog.tsx`: New browser in two steps (name, note, logins, sharing; then the Chrome profile's sites to copy, Google signed in by hand). Import more logins is its second step.
- `BrowserChoice.tsx`: each board's browser list, a hard limit (Default browser only, or Only these: board browsers and your own Chromes), the ticket and schedule pick that offers only the board's browsers (`boardAllowed`), and the helpers that read and save picks.
- `DevicesDialog.tsx`: shared devices.
- `SignInPause.tsx`: a task waiting for a sign-in in a board browser (`Ticket.signInPause`): the banner on top of the ticket, the same card in its chat and the board card's chip. One button per state: Sign in, Cancel while its window is queued, I'm signed in while it is open (inside the app also Show the sign-in), Try again.
- `signInWords.ts`: the words of each of those states, shared with the alerts (`features/chat/signInAlert.ts`).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

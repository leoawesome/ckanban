# browsers

Shared browsers and devices, and the terminal view of the side panel (`TerminalView.tsx`).

- `BrowsersDialog.tsx`: The Browsers window (top bar on a computer, More on a phone). The board's browsers as a list, then the picked one's page (what it is for, sharing, signed-in sites, Open window (tasks keep working), the "Site won't let you sign in?" link to the window without AI and, while that window is open, the tasks waiting for it with "Done, give back to AI", Import more logins, Make default, Remove), your own Chrome (the Claude-only switch) and each board's list (also set from a browser's page: Boards that can use it).
- `signedSites.ts`: the page's "Signed in to" rows: Signed in, Ends soon or Signed out per site, and its fix (Copy again from its Chrome profile, or Sign in, which opens the window without AI for Google and the normal window for other sites).
- `NewBrowserDialog.tsx`: New browser in two steps (name, note, logins, sharing; then the Chrome profile's sites to copy, Google signed in by hand). Import more logins is its second step.
- `BrowserChoice.tsx`: each board's browser list, a hard limit (Default browser only, or Only these: board browsers and your own Chromes), the ticket and schedule pick that offers only the board's browsers (`boardAllowed`), and the helpers that read and save picks.
- `DevicesDialog.tsx`: shared devices.
- `SignInPause.tsx`: a task waiting for a sign-in in a board browser (`Ticket.signInPause`): the banner on top of the ticket, the same card in its chat (Open window, Done, carry on) and the board card's chip.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

# claudeAccounts

Several Claude accounts on one Mac, switched in one tap (idea from Orca). `AccountList` is the "New runs use" list in
the header usage panel (desktop) and the phone More sheet's usage box: one row per account with its plan usage, a
tap makes it the one new runs use, "+ Add account" makes the next letter and opens the sign-in sheet for it, and a
picker marks which account Chrome's extension is signed in to. Runs that need Chrome always use that account (Claude in
Chrome only pairs with it); the server decides (`ckanban_core::claude_accounts`, `/api/claude-signin/accounts*`).
`useClaudeAccounts` keeps one copy of the list for the page; `accountsText.ts` has the words (pill, rows, cards, toast).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

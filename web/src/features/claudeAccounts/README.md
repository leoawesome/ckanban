# claudeAccounts

Several Claude accounts on one Mac, switched in one tap (idea from Orca). `AccountList` is the "New runs use" list in
the header usage panel (desktop) and the phone More sheet's usage box: one row per account with its plan usage, a
tap makes it the one new runs use, "+ Add account" makes the next letter and opens the sign-in sheet for it, and a
picker marks which account Chrome's extension is signed in to. Runs that need Chrome always use that account (Claude in
Chrome only pairs with it); the server decides (`ckanban_core::claude_accounts`, `/api/claude-signin/accounts*`).
"Switch by itself" (on by default, below the list) lets the board change accounts: when the account new runs use
runs out, new runs use the next one with usage left, and a run cut off by the limit carries on there in the same
conversation; Chrome tickets stay on Chrome's account and wait. The rule with manual picks: a tap on an account makes it
your pick. It stays until it runs out; then the board moves new runs to the next account and back to your pick when it
resets. Turning the switch off keeps the account in use now as your pick. The board says each switch in a toast
(`claude-accounts.switched`), the pill shows "Auto" while the switch is on, and a card that carried on says "A ran out
at 17:42. Carrying on with B.".
`useClaudeAccounts` keeps one copy of the list for the page; `accountsText.ts` has the words (pill, rows, cards, toast).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

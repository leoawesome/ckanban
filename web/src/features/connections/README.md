# connections

The Connections window (`ConnectionsDialog.tsx`): one list of ckanban connections that every AI and the automations can
use (`ConnectionList.tsx`: rows and Add connection), each with its page of switches per AI, automations and boards
(`ConnectionPage.tsx`), Claude's own connectors folded below and marked Claude only (with Share with every AI), and the
Keys tab (`KeysBox.tsx` is the chat's key box). Plain words for both live in `connectionText.ts`. The API is
`/api/connections` (`lib/api` `connections`, `addConnection`, `updateConnection`, `connectionSignIn`...).

The chat's connect box (`ConnectBox.tsx`, its states in `connectBoxState.ts`) is what Claude shows with
`ask_connection`. The box and the window's Claude's own rows share the sign-in bits in `claudeSignIn.ts` and
`PasteRedirect.tsx`; `passConnect.tsx` holds `openSignIn` (only http(s) sign-in pages) and the automations' pass helpers.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`). macOS file
names ignore case, so a helper never shares a component's name in another case (`connectBoxState.ts`, not `connectBox.ts`).

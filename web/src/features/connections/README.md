# connections

Connections: MCP servers, passes and keys (`ConnectionsDialog.tsx`, `KeysBox.tsx`, `passConnect.tsx`), and the chat's
connect box (`ConnectBox.tsx`, its states in `connectBoxState.ts`) that Claude shows with `ask_connection`. The box and
the window's For Claude tab share the sign-in bits in `claudeSignIn.ts` and `PasteRedirect.tsx`.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`). macOS file
names ignore case, so a helper never shares a component's name in another case (`connectBoxState.ts`, not `connectBox.ts`).

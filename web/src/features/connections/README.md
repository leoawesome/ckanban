# connections

ConnectionsDialog.tsx has Board connections (services, board keys and Claude Code tools) and a read-only
Teammate connections view. GET /api/connections?board=… returns teammateAccess for new Claude runs.
ConnectionList.tsx and ConnectionPage.tsx handle board services; ConnectionPage.tsx saves with the Save bar of Board settings
and asks before ‹ or Back drops a change. ConnectBox.tsx handles Claude Code sign-ins.
Older claude.ai requests can be skipped. KeysBox.tsx handles chat keys.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`). macOS file
names ignore case, so a helper never shares a component's name in another case (`connectBoxState.ts`, not `connectBox.ts`).

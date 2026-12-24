# update

The update banner under the header on a released board (a build from source, version "dev", shows none):
a new version with Update now (`POST /api/update`) and What's new, Downloading and checking, installed and waiting
for running tickets with Restart now (`POST /api/restart/now`), Restarting, "You're on vX" with its What's new (`justUpdated` of
`GET /api/version`, once per update in this browser) and a failure with its reason and Try again. Progress comes from
`install` of `GET /api/version`, kept current by App from the `update.updated` event.

When that banner has nothing to say, its place shows `AiUpdateBanner.tsx`: newer versions of the AI tools (Claude Code,
Codex, Gemini, Grok) with Update (`POST /api/ai-tools/:id/update`), then the update's progress and its new models. Its
words are in `aiUpdateText.ts` (on a phone a new version is one short row); the × hides one version of one AI in this browser. State comes from `useAiTools`, kept
current by the `ai-tools.updated` event.

`RestartNote.tsx` says once that a restart waits: a pill in the header on a computer, a one-line strip on a phone (drawn by
`UpdateBanner.tsx`), both opening the details. An installed update says it in its own banner. `updateText.ts` words it: a quiet wait keeps
new work going; only the 6 hour backstop or Restart now holds it.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

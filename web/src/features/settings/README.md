# settings

Board and app settings dialogs: Board settings and New board, phone access (`PhoneAccessDialog.tsx`, with the Tailscale tab and the "Your web address" tab in `CloudflareAccess.tsx`), bug reports and what the board learned.

- Board settings (`BoardSettingsDialog.tsx`): the window for an existing board, a side list of five sections and one Save for all of them. Each section is its own file: `GeneralSection.tsx`, `AiSection.tsx` (AI and models: who new tickets start with, with a link to Team where that is picked (`WhoRows.tsx`); without a default teammate, the default AI, one card per AI with Claude's accounts read only, then `TasksGroup.tsx`, "Who does tasks": one row per kind of task with its teammate, model and effort; what a row means and saves is in `taskWho.ts`), `WorkSection.tsx`, `ChecksSection.tsx`, `ToolsSection.tsx`; their rows and groups come from `settingsParts.tsx`. Words, summaries and the unsaved-change count are in `boardSettingsText.ts`.
- New board (`ProfileDialog.tsx`): a folder and a name, the rest under "More options".
- Both share `useBoardForm.ts`: every setting's state, what needs fixing, what changed since the form opened or was last saved, and the two save bodies (`createBody`, `updateBody`).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

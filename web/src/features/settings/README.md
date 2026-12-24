# settings

Board and app settings dialogs: Board settings and New board, phone access (`PhoneAccessDialog.tsx`, with the Tailscale tab and the "Your web address" tab in `CloudflareAccess.tsx`) and bug reports. What the board learned is on the Memory page (`../team/Learned.tsx`).

- Board settings (`BoardSettingsDialog.tsx`): one page with one Save. Board, This Mac, Publishing (`GeneralSection.tsx`), Where tickets work (`WorkSection.tsx`), one row "Teammates and models" that says what this board sets itself and opens Team → Defaults on it (`TeamRow` in `WhoRows.tsx`), two folds (`Fold` in `settingsParts.tsx`) and Delete. The folds: "Getting each copy ready" (`CopySection`) and "Checks and limits" (`ChecksSection.tsx`, and `BoardAiGroups.tsx` for Ultracode and the AI of meetings, which only a board has). A fold opens by itself when a value in it differs from its default or needs fixing (`foldsHold`).
- Team → Defaults (`TeamDefaults`, same file) uses the same form for all boards or one: `AiSection.tsx` (the default teammate, small jobs, one card per AI with its version and Update, `AiVersion.tsx`; the Claude card ends with the closed Accounts row, `ClaudeAccounts.tsx`: choose, add, sign in to and remove Claude accounts and "Switch by itself", saved at once for all boards; the only place that shows there are several) and `TasksGroup.tsx` (Who does tasks: one tappable line per kind of task, "Follow the ticket" or a teammate, with the model and effort it will run on, all in one closed row while every kind follows the ticket; what a row means and saves is in `taskWho.ts`).
- Rows and groups come from `settingsParts.tsx`. Words, the unsaved-change count and what the folder field says when the server refuses it are in `boardSettingsText.ts`.
- New board (`ProfileDialog.tsx`): a folder and a name, the rest under "More options".
- Both share `useBoardForm.ts`: every setting's state, what needs fixing, what changed since the form opened or was last saved, and the two save bodies (`createBody`, `updateBody`).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

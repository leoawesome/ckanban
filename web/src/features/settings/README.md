# settings

Board and app settings dialogs: Board settings and New board, phone access (`PhoneAccessDialog.tsx`, with the Tailscale tab and the "Your web address" tab in `CloudflareAccess.tsx`) and bug reports. What the board learned is on the Memory page (`../team/Learned.tsx`).

- Board settings (`BoardSettingsDialog.tsx`): the window for an existing board, one scrolling page with one Save. Team Defaults uses the same AI and task fields, with shared choices or a single board’s exceptions. Each section is its own file: `GeneralSection.tsx`, `AiSection.tsx` (AI and models: who new tickets start with, picked here with the same board default as Team; the Small jobs list shows every teammate, one that can't do them greyed with the reason under the name; without a default teammate, the default AI, one card per AI, with its version and Update, `AiVersion.tsx`), `TasksGroup.tsx` (Who does tasks: one tappable line per kind of task, "Follow the ticket" or a teammate, with the model and effort it will run on; a sheet picks who and an effort step; what a row means and saves is in `taskWho.ts`), `WorkSection.tsx`, `ChecksSection.tsx`; their rows and groups come from `settingsParts.tsx`. Words, summaries and the unsaved-change count are in `boardSettingsText.ts`.
- New board (`ProfileDialog.tsx`): a folder and a name, the rest under "More options".
- Both share `useBoardForm.ts`: every setting's state, what needs fixing, what changed since the form opened or was last saved, and the two save bodies (`createBody`, `updateBody`).

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

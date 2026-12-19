# team

Teammates, squads and memory: the Team screen (`Team.tsx`) and the teammate and squad cards in the chat.

The Team screen has four tabs (saved in `ckanban.team.view`):
- **Defaults** uses the settings editor to change the shared choices or one board at a time.
- **Teammates**: one list (`TeammateList.tsx`: default first, then A to Z; All, Busy and Resting; Find from 13 teammates) and a teammate's page (`TeammatePage.tsx`: close-up desk, Right now, Jobs, Runs on, What it does, Memory, Meetings, Make default, Delete). Side by side on a wide panel, list then page on a phone or a panel under 760px. When no AI is signed in it shows "Nobody can work yet" with a Sign in row per AI.
- **Squads**: `../huddle/HuddleTemplates.tsx` (each squad's purpose and faces, a sheet with who is in it, Start a meeting, Edit or Copy to change, Reset or Delete), then past meetings (`../huddle/HuddleList`), which used to be the Huddles segment.
- **Memory**: `MemoryTab.tsx` (what every teammate knows, what only one knows, where each line came from, "Only when you're there", add, edit, forget with Undo, then Recent changes from `../settings/Learned.tsx`).

Sheets (all `Modal.tsx`) live in `TeamSheets.tsx`: `EditSheet` (face, name with the handle shown while typing, what it does, its instructions, and under More: files, meetings, lead, which boards), `JobSheet` (give a job to someone else), `DeleteSheet` (who takes each job and desk, prefilled; what it leaves; Undo afterwards), `NewDefaultSheet` (pick a new default before deleting the default). What it runs on uses `RunsOnSheet.tsx`.

- `teamPageText.ts`: the screen's pure rules and words (order, filters, "where" line, a place's words, the hand-over's prefill, memory sources), tested in `teamPageText.test.ts`.
- `TeammateEditor.tsx`: the full editor, now only for a teammate an AI proposes in a chat (`propose_teammate`).
- `RunsOnSheet.tsx`: `RunsOnCard`, `RunsOnPicker` (every AI with its state and models, then efforts) and `RunsOnSheet` (the picker in a Modal). Rules mirrored from the server in `runsOn.ts`.
- "Add a teammate" opens "Who joins next?" (`../joining/AddTeammate.tsx`); `galleryText.ts` has the gallery's groups, titles and free names.

Words on screen: teammate, desk, visiting, resting, carry on, meeting, huddle, squad. Never bot, helper, host, owner or twin.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

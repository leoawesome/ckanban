# team

Teammates, squads and memory: the Team page (`Team.tsx`), the Memory page (`MemoryPage.tsx`), and the teammate and squad cards in the chat. Both are full pages that `app/App.tsx` puts in the board's place; neither is a side panel.

The Team page has three tabs (saved in `ckanban.team.view`):
- **Defaults** uses the settings editor to change the shared choices or one board at a time.
- **Teammates**: a card each (`TeammateList.tsx`: default first, then A to Z; All, Busy and Resting; Find from 13 teammates). A card opens the teammate at full width (`TeammatePage.tsx`: head with Chat and Start a meeting, Right now, How it works, Routines, Jobs, Meetings, Access and activity, Make default, Delete); a shared teammate's own parts are in `BotProfile.tsx`. The cards stay mounted out of sight, so going back finds the same scroll and keyboard place. When no AI is signed in it shows "Nobody can work yet" with a Sign in row per AI.
- **Squads**: `../huddle/HuddleTemplates.tsx` (each squad's purpose and faces, a sheet with who is in it, Start a meeting, Edit or Copy to change, Reset or Delete), then past meetings (`../huddle/HuddleList`), which used to be the Huddles segment.

The Memory page is one column with a row of buttons on top:
- **Every teammate**: the lines all of them get, This board then All boards, with Find, Add a line, Edit, Open the ticket, and Forget with Undo.
- **@name**: what only that teammate knows: its notes for all boards and for this one (`Notes` in `BotProfile.tsx`), or its learned lines for an older kind of teammate.
- **Recent changes** and **Seen once** (`Learned.tsx`): 20 at a time, with Undo and Redo, Save now and Drop. Opening Recent changes marks them seen, which clears the count on Memory.

Both pages report an unsaved edit through `onDirty` (App asks before leaving) and what they show through `onPlace` (so Back can show it again).

Sheets (all `Modal.tsx`) live in `TeamSheets.tsx`: `EditSheet` (face, name with the handle shown while typing, what it does, its instructions, and under More: files, meetings, lead, which boards), `JobSheet` (give a job to someone else), `DeleteSheet` (who takes each job and desk, prefilled; what it leaves; Undo afterwards), `NewDefaultSheet` (pick a new default before deleting the default). What it runs on uses `RunsOnSheet.tsx`.

- `teamPageText.ts`: the pages' pure rules and words (order, filters, a card's line and tag, a place's words, the hand-over's prefill, memory sources), tested in `teamPageText.test.ts`.
- `TeammateEditor.tsx`: the full editor, now only for a teammate an AI proposes in a chat (`propose_teammate`).
- `RunsOnSheet.tsx`: `RunsOnCard`, `RunsOnPicker` (every AI with its state and models, then efforts) and `RunsOnSheet` (the picker in a Modal). Rules mirrored from the server in `runsOn.ts`.
- "Add a teammate" opens "Who joins next?" (`../joining/AddTeammate.tsx`); `galleryText.ts` has the gallery's groups, titles and free names.

Words on screen: teammate, desk, visiting, resting, carry on, meeting, huddle, squad. Never bot, helper, host, owner or twin.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

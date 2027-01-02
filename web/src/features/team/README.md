# team

Teammates, squads and memory: the Team page (`Team.tsx`), the Memory page (`MemoryPage.tsx`), and the teammate and squad cards in the chat. Both are full pages that `app/App.tsx` puts in the board's place; neither is a side panel.

Team uses the grey page ground. The top row has an outlined Add teammate (+ on phones) on Teammates and Defaults. On Squads, New squad sits on the right above 720px and beside the introduction on phones. It hides while editing. Shift+N follows the tab and does nothing in the squad editor. The Add teammate command always opens the teammate form. The Team page has three tabs (saved in `ckanban.team.view`):
- **Defaults** uses the settings editor to change the shared choices or one board at a time. It starts on All boards; Board settings opens it on This board (`board` in `TeamRequest`).
- **Teammates**: a card each (`TeammateList.tsx`: default first, then A to Z; All, Busy and Resting; Find from 13 teammates). A card opens `TeammatePage.tsx`. The head has Chat for shared teammates, Edit and Meeting. Right now lists every place and Meetings. Settings groups Setup, What it knows, What it does by itself and More. Below 960px they are two tabs. On wider screens they sit side by side with More below Meetings. `TeamRequest.settings` remembers the tab for Back. A shared teammate's extra rows and dialogs are in `BotProfile.tsx`. Its Routines (also on the Schedules page) are `BotRoutines.tsx`: the Look around row and the suggestions; the row opens `LookWindow.tsx` (settings and activity by day, one row per ticket with its latest update, total cost and earlier actions, plus individual rounds without a ticket), with the words in `lookText.ts`. The cards stay mounted out of sight, so going back finds the same scroll and keyboard place. When no AI is signed in it shows "Nobody can work yet" with a Sign in row per AI.
- **Squads**: `../huddle/HuddleTemplates.tsx` (each squad's purpose and faces, a sheet with who is in it, Start a huddle, Edit or Copy to change, Reset or Delete), then live and past huddles (`../huddle/HuddleList`). Only the Squads tab shows the live count.

"Home board" under Setup opens `HomeBoardSheet.tsx`: the board the teammate's chat on the Chat page happens on, or none. Its message has Undo.

With Chat enabled, What it knows opens the teammate’s chat rules and Setup lets you make it main on Chat with Undo. The ticket default stays separate.

A teammate on Claude has a Claude accounts row under More: it opens Defaults for all boards at the Claude card with the accounts open, and Back returns to the teammate (`accounts` in `TeamRequest`).

The Memory page (`MemoryPage.tsx`) is the one memory all teammates share, on one page: Find and Add, a switch with two big buttons, **This board** and **All boards** (each with its counts), then the open side in two columns (one on phones). Find looks on both sides: its count takes the switch's place and each match sits under its side's name. Add starts with the open side's scope. After Add, Edit or Undo the page opens the side the line is on and puts the keyboard on it (`reveal`); an Undo in the list of changes says where the line went, with Show.
- **Rules**: in the prompt in full, the first 5 and then "Show all". One marked `withUser` ends its small line with "only when you’re there" (tasks that work alone and meetings don't get it); Edit can take that mark off, not put it on. A row opens to Edit, Open the ticket and Forget with Undo.
- **Facts**: by topic, only titles in the prompt, with how often each was opened. This board's last group is Claude's own memory of the project, to read only, with no count of how often it was opened (Claude opens those files itself) and left out of the side's number of facts.
- **Clean-up and changes** (`CleanUp.tsx`): Clean up now, and every change with Undo and Redo, 20 at a time. Opening it clears the count on Memory.

`LineSheet.tsx` is the dialog for Add and Edit; `memoryText.ts` has the words (where a line came from, what a change did), tested in `memoryText.test.ts`.

The Team page reports an unsaved edit through `onDirty` (App asks before leaving) and what it shows through `onPlace` (so Back can show it again).

Sheets (all `Modal.tsx`) live in `TeamSheets.tsx`: `EditSheet` (face, name with the handle shown while typing, what it does, its instructions, and under More: files, meetings, lead, which boards), `JobSheet` (give a job to someone else), `DeleteSheet` (who takes each job and desk, prefilled; what it leaves; Undo afterwards; when the team changed meanwhile the board's 409 carries the choices of now and they show in place, with one line only if they differ), `NewDefaultSheet` (pick a new default before deleting the default). What it runs on uses `RunsOnSheet.tsx`.

- `teamPageText.ts`: the pages' pure rules and words (order, filters, a card's line and tag, a place's words, the hand-over's prefill), tested in `teamPageText.test.ts`.
- `TeammateEditor.tsx`: the full editor, now only for a teammate an AI proposes in a chat (`propose_teammate`).
- `RunsOnSheet.tsx`: `RunsOnCard`, `RunsOnPicker` (every AI with its state and models, then efforts) and `RunsOnSheet` (the picker in a Modal). Rules mirrored from the server in `runsOn.ts`.
- "Add a teammate" opens "Who joins next?" (`../joining/AddTeammate.tsx`); `galleryText.ts` has the gallery's groups, titles and free names.

Words on screen: teammate, desk, visiting, resting, carry on, meeting, huddle, squad. Never bot, helper, host, owner or twin.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

`EditAppearance.tsx` opens from Edit beside Chat, the face, or the desktop Chat header. It stages a label and face, keeping the handle. Shared teammates use BotEditor for creation with an optional face. Older boards use AddTeammate.

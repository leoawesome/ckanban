# team

Teammates and squads: the Team tab (`Team.tsx`) and the teammate and squad cards in the chat.

- `TeammateEditor.tsx`: the teammate editor (big face, one name, Runs on, "Who it is and what it does", plain rows, Save in the dock). Renaming uses the rename route and moves the saved look (`moveLook`).
- `RunsOnSheet.tsx`: `RunsOnCard` (the one row that says what it runs on, amber when its AI can't run or its model is gone), `RunsOnPicker` (every AI with its state and its models under it, then efforts in that AI's names; `columns` for the desktop in-place view) and `RunsOnSheet` (the picker in a Modal; `note`, `doneLabel`, `secondary`, `busy` for the start-huddle screen). Rules mirrored from the server in `runsOn.ts`.
- A twin (`twinOf`, made by "Also ask <AI>" in a huddle) has a "twin of @x" chip in the list and a line over its editor.
- `LearnedSheet.tsx`: the editor's last plain row, "Learned · N things", and the list it opens (Modal: sheet on a phone): every line the teammate is told, under All boards and This board only, with where it came from, remove and add. `learnedText.ts` counts as the server sends (first 30 lines per file, both scopes, `_all` not counted); the gallery's "Learned N" tag uses the same count.
- `TeamGallery.tsx`: "Add a teammate", the gallery of built-ins (`galleryText.ts` has its groups and words). "+" adds with the defaults and an Undo toast; a row opens the editor filled in.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

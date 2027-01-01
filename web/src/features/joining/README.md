# joining

Where a teammate comes in: the first one at setup, its first ticket, and every one after that. All three show the same
close-up desk with a face, a speech bubble and a nameplate.

- `FirstTeammate.tsx`: setup's last step, full screen. Filled in from the AI that is signed in, so "Welcome Claude" is one tap (`POST teammates/first`). Setup creates one bot. The Chat page opens it too, on an install without a board (`slug="~"`, `forChat`: no first ticket after it). Add more from Team. No AI signed in: the free desk with the ways to sign in (`GetAi.tsx`). `App.tsx` opens it by itself on a board that `needsFirst`, once per board and browser when skipped; the "Get started" list and New ticket's empty seat open it again.
- `FirstTicket.tsx`: the question right after it, three ideas and a field, or "Go to the board".
- `AddTeammate.tsx`: "Who joins next?". "Good at" is the gallery (five first, "Show all" for the rest, those on the team marked) or "Someone new" the user describes. Open it from anywhere with `<AddTeammate slug onClose onJoined onOpen />`: it loads what it needs, saves for all boards, shows the toast with Undo, and calls `onJoined(handle)` (`null` after Undo).
- `JoinStage.tsx`: the stage (`JoinStage`), the nameplate field (`NamePlate`), the sixteen faces (`FaceGrid`) and the "Runs on" line (`RunsLine`). One live 3D face at a time, flat under reduced motion (`desk/CloseUpDesk.tsx`).
- `AiSheet.tsx`: "What does Claude run on?" at setup (`AddTeammate` uses the fuller `team/RunsOnSheet.tsx`).
- `joinText.ts`: names, lines and small rules, no React (`joinText.test.ts`). `joining.dom.test.tsx` walks the screens.

A screen here never names an AI the user doesn't have: take names from the gallery's `ais`, never write "Claude" as a word.

The joining preview reads `role-faces.json` in the server’s team folder. The gallery sends available faces for each role and for unknown roles. The server runs the same chooser again when saving. A manual pick takes priority.

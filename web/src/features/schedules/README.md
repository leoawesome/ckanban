# schedules

Schedules, one-time jobs (a ticket, a command, or a reminder set in a chat of the Chat page) and automations: their dialogs, cards in the chat and the text helpers. `WaitingJobs.tsx` is the list of waiting jobs (and "Also cancel these jobs") every ticket delete confirm shows.

`SchedulesPage.tsx` is the page: its Schedules and Automations tabs (`SchedulesDialog.tsx`, `AutomationsDialog.tsx`). Whose items it shows is picked in the top bar's dropdown (`../../app/BoardPicker.tsx`, which adds "All boards" and counts while this page is open); `App.tsx` keeps that choice. `boards.tsx` holds what is about boards: grouping, counts, "Which board?" and live updates of boards other than the app's. Every row carries its `board`; name an item by board and id (`itemKey`), since two boards can hold the same id, and send its actions to `item.board`.

`RoutinePage.tsx` also holds an item's detail with its list of runs; `runEnding.ts` has the words for how a run ended.

`cronTime.ts` turns the schedule form's choice, time and day into the cron code that is saved, and back; a code the choices can't say stays under Custom, as it was.

Saving an automation or a schedule goes through `saveSend.ts`: one save at a time, then the window closes and a toast says it saved (or, when the window was already closed, that it failed). An edit sends only the fields that differ from the form as it opened (`formChanges.ts`), so what an AI changed meanwhile stays; a changed check script that waits for the user always goes along, since Save accepts it.

Components are PascalCase `.tsx`, the rest camelCase. Unit tests sit next to their source (`*.test.ts`).

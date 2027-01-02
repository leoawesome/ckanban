# components

Before finishing, walk [both lists](../../screen-checklists.md).

Building blocks used by several features: `Modal.tsx`, `Select.tsx`, `MenuSheet.tsx`, `ConfirmDialog.tsx`,
`icons.tsx`, `toast.tsx`, `tapFailed.tsx` (the message for a tap that did not reach the board), form parts and small pills and buttons. They know nothing about a single feature.
Component files are PascalCase; files that export many small parts (`icons.tsx`, `toast.tsx`, `formParts.tsx`) keep
their lower-case name.

`MenuSheet.tsx` gives a menu its phone sheet and its Back step: Back closes the menu and nothing else, so a menu adds no
`useBackEntry` of its own. On a phone a tapped alert closes it too. An item that opens a page or a ticket does it in `afterBackSteps` (`app/backEntry.ts`).

`Modal.tsx` closes when an alert is tapped (`ALERT_OPENS`, `lib/alertOpens.ts`), so the alert isn't hidden
behind it. While any open window holds unsaved work, all stay: a `guard`, a form with `useFormDirty`, or words typed in a
field (not a search field; a field that saves by itself says what is saved in `data-saved`). `ownAlert` is for a window
that listens itself. A sheet or search of its own that is only for picking uses `useAlertShuts` (`lib/layers.ts`).

`toast.tsx`: an error shows also while the board isn't answering. A load in the background passes `quiet: true`, as the strip
under the header says it then; a tap never does. On phones `toastOrder.ts` groups timed Undos behind the newest.
Their clocks run while folded and pause while open. `toastLayout.ts` fits the group as one item and leaves space for other messages.

`AttachmentChips.tsx` draws what is attached with every message box, in one row that slides sideways (`useRow`: a new file
slides into view, ✕ leaves the row where it is) and in the order the lines appear in the text: a square
tile for each photo (`![image](/api/attachments/…)`, read by `draftAttachments` in `lib/attachText.ts`) and a chip for each
other file; ✕ removes the line or cancels the upload. A photo the board found incomplete (`incompletePhotos` in
`lib/chatUploads.ts`) says so beside its tile until the page reloads. A tile opens `PhotoViewer.tsx`, the full-size photo viewer shared
with the question form and the chat history (previous and next by button, ← → or a swipe; a tap or the slider makes the
photo bigger; Open original). `ZoomPicture.tsx` is that slider and its stage, also used by the live browser picture.

`DeletedMark.tsx` is the small grey "Deleted" by the name of a teammate that was deleted, wherever a message or past work
says who did it; its face gets the class `gone`. Names come from `authorName` in `hooks/botNames.ts`. A hidden teammate has no mark.

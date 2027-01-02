# How to use these lists

Before finishing a change, walk the whole list for each screen you touched, including the parts you left alone.

- For Changes, its styles or line comments, use Changes tab.
- For `src/features/chatpage`, use Chat page. For `src/features/chat` or `src/features/ticket`, use Ticket chat.
- For `src/app/` (including `styles.css`), `src/components/`, `src/hooks/` or anything both chats use, such as a message box or row, do both lists.

These checks are extra to the tests and [screenshots](README.md#every-change-works-on-desktop-and-phone). No recording or user check is needed.
Fix failures you caused before landing. For other failures, open a Backlog ticket unless one exists.
**When the user or a check finds a new bug here, add or sharpen a line in the same commit as the fix.**
Keep each list to about 12 checks. Merge or drop a line to make room.

## Chat page

Start `bun run practice-board chat`. Choose Chat. On a phone check no row is selected and counts stay until you open Pip. Tap Chat from the conversation and from another tab. Both show the list. Reopen Pip. Start with the default column widths.
Use 1280×800 on a computer and 390×844 on a phone. Use 390×465 for the keyboard.

1. At 1680×1000, click a middle message mark. Its message comes into view. Marks sit at the chat's right edge, clear of tickets. They need over 856px of chat width, so disappear at 1280×800 and on phones. (Fixed in 8bac41f7f)
2. On both devices in light and dark, scroll up and back down. Messages pass behind the floating glass box. The last one ends above it. The glass must not flash as it reaches the bottom. (Fixed in b235ddbeb)
3. At 1680×1000 in light and dark, tell the icons, teammates, chat and tickets apart. Focus a divider and press an arrow key. Columns still fit without overlap. Double-click to reset.
4. At 1280×500, scroll All tickets down, expand Done today and open “Bigger text on the opening hours sign”. Scroll inside the ticket. Both headers stay put. (Fixed in 288343791)
5. Point at `docs/menu-notes.md` in that column. A small menu opens by the link. A phone sheet here is a failure. (Fixed in 4663ea00c)
6. With a phone share and no board yet, only teammates appear and New board does not cover the picked chat. Back shows the teammate list with Not sent beside the draft. Open offline, reconnect and expect the picker. Reload or open an alert during upload and check the file comes back once with typed words. Phone Back asks before discard, cancels the question, closes Move it to and leaves an unsaved ticket choice unanswered. Edit older words then Change twice. Only the share and following words move. Check Shared, for lines up with the file card, including with Try again. A failed card says "Didn't upload" with no motion, Send stays off and still, Try again restores progress and ✕ removes the file. At 1280×800, select words in the answer and press Add to Chat. Repeat in Full screen. Each selection adds one quote to the ticket's box.
7. From Inbox and Schedules, open a teammate link and tap a chat alert. On phones each shows the named chat, Back opens the list and a second Back returns to the starting page. Reload inside a chat and check Back again. From a direct link switch to Inbox, then Chat. Back on the list still returns to Inbox. Use Back beside the chat, then Full screen again. Press Esc twice. First the column returns, then the list at the same ticket. Mark a ticket done and immediately open another. The new ticket stays open, even on another board.
8. Open “Let customers pick a pickup time” under Working. Choose + then Side question. Type a question and press Ask aside. A separate reply opens. Close it and repeat in Full screen. (Fixed in 4cd632916)
9. Back in the list, use Answer on “Opening hours for the holidays”. In both chats, type a long answer. On a touch phone check equal text insets, Camera then Picture on a separate row at the right, a tap in the empty row focuses the words and photos appear below. On a computer only Picture sits beside the words. Clear the draft and send the suggested answer. Pip's chat shows one answered row while it runs. The ticket leaves Needs you.
10. At the bottom on both devices, send a short message. It appears once and the chat follows Pip's reply to the end.
11. With a restart waiting on the phone, the strip sits below the top row, at the same height as on Board. At 960px “System Architect” fits with Teammates reduced to its icon and count, with a tooltip and accessible name. At 390px “System Architect” fits beside Back with its news count and the gear. The gear opens Search messages and Start fresh. Check Undo. Open +. The waiting pill stays behind the sheet and cannot intercept Photo, Camera or File. Take a photo while turning sideways and back. The photo and typed words stay in the box. Close the Add sheet if open and tap the waiting pill above the box. Open “Find a vet for the cat near the shop” in the sheet. Even on the first visit to a teammate’s own board, Back returns to the list, then to Chat. With a reminder last, check the files, Done, Undo and all three Remind me later choices. The menu and buttons clear the pill and message box even at keyboard height. The face stays at the bubble bottom even with wrapped buttons or either Undo row. The dot before Undo has equal gaps. Failed refreshes stay quiet, failed taps show one error. Old reminders show their words without buttons. The pill clears the last message and hides while typing and during Undo. Open the current teammate’s settings from the gear, including from a direct Chat link. Back returns to the chat. All tickets remains below the teammates even without the pill. Type at keyboard height. The box has 12px on each side at both phone heights. The box and Send fit without sideways scrolling.

12. At 360px with a long name like System Architect, check that Message and Steer each stay one line, shortening with … as needed. The microphone shares its spot with Send for text or a file. Double-tap Send and check recording stays off. Tap the microphone in an empty box. During download keep typing. Ready waits for another tap. Check that sound moves the bars, silence settles them and reduced motion shows a steady sound indicator. Interrupt polling briefly and check it resumes. Confirm a recording and check the cursor lands after both parts without sending. Switch teammates during conversion and check only the original draft gets the text.

## Ticket chat

Run `bun run practice-board <scene>` for each scene below. Open tickets from Board.
Use 1280×800 on a computer and 390×844 on a phone. Use 390×465 for the keyboard.
Start in `chat`. Expand Done if folded and open “Bigger text on the opening hours sign”.

1. Paste six short lines into the box without sending. At 1280×480 and keyboard height in light and dark, scroll up and down. Messages pass behind floating glass. The last reply clears the box at the end. Stopping at a tall form still blurs what is behind the box. (Fixed in b235ddbeb)
2. At those heights, scroll to the top. Close and reopen the ticket without reloading. The first message stays in view. The down arrow takes you to the newest reply.
3. At normal sizes, point at `docs/menu-notes.md` on the computer and hold it on the phone. Expect a small menu by the pointer and a sheet on the phone. (Fixed in 4663ea00c) In “Valentine page with the rose boxes”, check Download beside Open away from the Mac, and ⋯ with both actions on a narrow Mac. Open a CSV from chat and scroll the table sideways. Only the table moves. Open a blank file and check it says “This file is empty”. Open an output link twice, closing the reader between visits. Back closes the reader then the ticket. In Share, Location shows the file name even in a subfolder, and the ending of a long name. Copy gives the whole path on one line. Turn the phone sideways above 720px. Menu rows (including theme, selects, tags, / and @) are at least 44px tall and the last one scrolls into reach. Share survives keyboard resize and closes across 720px.
4. On both devices, select a few words in the answer. Add to Chat puts the words in the box as a quote.
5. On a touch phone, open + then Camera. Turn sideways past 720px before accepting the picture. It joins the typed words once. Repeat turning back before accepting. Attach seven pictures. They stay in one row that slides where space runs out. Reach the last picture with Send still visible, even at keyboard height. (Fixed in adad39730)
6. At 1680×1000 widen the ticket from its left edge. Close Ticket details and reopen it with the title. Messages and box stay centred in the available chat space. (Fixed in 93f9e4597)
7. Check Steer System Architect… stays one line beside the microphone and Stop. Type and clear a word, then tap the microphone beside Stop. Escape cancels recording and leaves the ticket open. Closing the ticket also releases the microphone. On the phone, open ⋯ and go back. Type at keyboard height. The menu closes and the box and Send fit without sideways scrolling.
8. On the phone open “Flyer for the spring market”. At keyboard height in light and dark, scroll to the end. The last line clears the Try again bar above the box. Its shadow follows the rounded corners.
9. In `feature`, open “Online shop: order a cake and pick it up” then Tasks on both devices. Each working row has a short bar, small step count and step name on one line. Pickup shows “Step 2 of 3”. The name uses the remaining room before shortening. (Fixed in 01241011b)
10. Close the ticket. Open plan usage from “2 working” on the computer or Menu on the phone. Bars, percentages and reset times line up in columns. The 5h highlight has room on both sides. Open it and read a long title in full. (Fixed in 01241011b)
11. In `huddle`, open “New order page: is it ready for customers?” In Huddle at 390×465 and 360×340, focus the box and type several lines. The tabs, latest message, box and Send stay above the keyboard. Scroll up and close and reopen the keyboard. The same line stays in view. At 844×390 scroll down to reach the box. Then send `@main Check the Pay button.` once. Return to Chat after the reply. On both devices, expand the single Huddle box. It contains the earlier messages and yours. (Fixed in dfc2ae391)
12. In a fresh `mixed` per device, open “Cakes for the shop window in January”. In ⌘K type “window” then “zqxv” at keyboard height. The box stays still, the spinner replaces the lens and Retry stays below results while retrying. Then use ⌘K to open “Plan the shop window” from In chats. The marked words stay between header and box even after the form loads. Repeat with “three things” and with the ticket already open. Open the ticket normally and scroll the form at keyboard height too. All choices and buttons are reachable above the box. Here, in Inbox and on the Chat page, move between questions with Next and Enter. No square surrounds the form. Tab still marks choices, fields, buttons and the folded answer. Choose Prices on the second question, review and send. The chat shows all three answers.

## Changes tab

Use invented files on the mixed practice board, in both themes.

1. Type a comment and switch files, tabs and tickets. Reopen the file. The pen marks the draft, the box scrolls into view without focus and Send excludes it. Escape outside leaves it intact. Inside, Escape asks before discarding. Add and discard both clear the pen.
2. At 390×465 and 360×465, add a comment and start another. The line, field and both buttons fit above the keyboard, also for Edit. Both send bars hide until the box closes, then each fits one row even with a long teammate name.
3. At 1280×800 scroll a long line sideways. The name, numbers, signs and comments stay readable. Hover and keyboard + still work. Check a draft whose line disappeared.
4. At 360×800 and 390×844 open a long renamed path. The name comes first, then the folder and old name. Counts stay visible. A deleted file offers no tap hint or comment action.
5. Hide whitespace changes on a file with only those changes. Its name stays over the explanation. Show them again and the same file returns.
6. On the shared page, read the same changes. No pen, draft, comment controls or tap hint appear.

## Activity

1. After Inbox on both bars, check that Activity has no count or dot. With Chat off the phone still has Board, Inbox, Activity and Menu. At 360px keep the safe inset, notices and bottom bar, with no top row. Check both themes.
2. Compare All and Sent in search. Open a message, its ticket on another board and Back. Check the open message, filter and scroll position. Repeat from a Learned row through Dreaming.
3. Scroll past a day boundary. A fold extends across pages only on the same local day. Check a retry with visible rows, a missing source and a repeat finish while scrolled down. New activity takes you to the latest version.
4. While scrolled down, let a working AI produce output, change the working list and edit a result without changing its time. No New activity button or movement. Return to the top to see the updates. A new history key or later finish does show the button.
5. Follow two rounds on the same ticket through its finish. Each round opens the card, including the main card for a hidden task. Keep one latest line even after loading an older page. Keep each sent message separately.
6. Reach the end or tap Show more during a refresh. The next page loads once even if the refresh fails. Changing filters discards both old replies.
7. Compare waiting, blocked, answered and snoozed tickets. Only current requests say Needs you. Answer while scrolled down. The cue clears on refresh without moving Working now or showing New activity. A failed check keeps the cue.
8. Compare Slack previews, expanded messages and the approved text. The warning stays even for two different people both shown as @someone. Other apps keep their text.
9. Check a failed night shows the reason once, including an old stopped night. Check two lines for a long working title on phones and one on desktop.
10. Check the arrow under the time points down then up on rows with details. Empty rows have no toggle. Ticket and Dreaming links have no arrow.

## Inbox

1. In mixed, snooze a row and expand Snoozed. Unsnooze sits beside the text on a computer. On a phone, Back from Answer and both swipe colours fill the card to the bottom corners. Snoozed rows do not swipe. Unsnooze folds the row away.
2. Mark blocked work done. The Undo note says “Moved to Done” and the board stamp says “Done”, even for a feature with a failed task. Undo and mark finished work done. It says “Shipped”.
3. On a phone mark three Inbox tickets done quickly. The next card’s button still works. Tap +2, then Undo on the oldest note. Only that ticket comes back.

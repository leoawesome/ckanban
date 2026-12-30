# Changelog

What changed in each ckanban release. Get the latest with `ckanban update`.

## Unreleased

## [0.24.0] - 2026-12-30

### A new look for the board
- The board is laid out in tiles, with *Need me* in the middle and a dock for the main pages. Empty tiles fold to one calm row, and the desktop and phone menus are shorter.
- Team, Memory, Schedules and Automations are full pages. Schedules and Automations share one page, with a dropdown for one board or all boards.
- The Inbox is the one list of what needs you. The bell and the Alerts page are gone.
- Office and other looks are removed. Your tickets and the looks you made stay saved.
- Drag boards into your own order in the board list.
- Press `G` and then a letter to open any page, and `?` to see all the keys.
- An open page loads a new version by itself at a quiet moment, and *What's new* shows after an update.
- A schedule's time is chosen without a code. *Schedules* also shows how each run ended.

### Talk to one teammate about every board (trial)
- The new Chat page lets you talk to a teammate that finds or makes tickets on any board, passes your answers on and tells you when a ticket needs you or is finished. Switch it on in Team → Defaults → All boards.
- Answer a ticket's questions, start its work or snooze it right there. The ticket opens beside the chat.
- A teammate can have a home board, work on other boards from its chat, ask another teammate and bring the answer back.
- Ask it to remind you, or to put a ticket off until later. A message stopped by a usage limit goes on when the limit ends.

### Share a ticket with a colleague
- Share one ticket by link. Your colleague types a name, and once you let them in they see its chat, tasks, changes and files live, without an account. It needs your own web address with Cloudflare.
- What they write waits for your *Send*. You can let a trusted person's ordinary messages through by themselves after a check.
- Keys are hidden on the shared page. Sharing ends when the ticket is done, when you stop it, or after 7 days without a visit.

### Dreaming
- Dreaming looks at your boards every night and improves what your teammates remember, with *Undo* on every change. Bigger ideas become Backlog tickets. Switch it on for each board on the Dreaming page.
- *Suggested work* offers up to three checked ideas at the top of Backlog.

### Browsers
- Board browsers open inside the app, beside the chat, on a computer and on a phone. The address bar finds pages you visited before and searches Google.
- One *Sign in* works for every site. Logins stay after you close the window, and saved passwords can be filled in without the AI seeing them.
- Open a web page from a ticket, use it and send comments on its parts. The picture of the AI's browser can be enlarged and zoomed.
- AIs can read a page's errors, hover, and take screenshots at exact sizes. Clicks are faster and say when they missed.

### Messages, questions and files
- A message an AI wants to send for you shows on a card with *Send*, *Edit* and *Not now*, and 10 seconds to undo. You can always allow status replies in one Slack thread.
- Question forms open a preview of each choice, take pictures in the answers and leave your typing alone. You can still answer a form you skipped.
- Comment on parts of a mockup or a web page in Outputs, and select words in a reply to *Ask* about them.
- Ask a side question about a working ticket without disturbing it.
- Audio recordings play in the chat. An opened file stands beside the answer and stays up to date.
- Start a ticket from only a picture or a link, or share one from an Android phone. The teammate names it.
- Messages, new tickets and photos are kept on a bad connection, and are not sent twice.

### Follow the work
- Working tickets and features show when they will probably be done, and say when they run late.
- *Tracking only* keeps a ticket on the board without asking for you. Snoozed tickets rest there too, until their time.
- A follow-up can wait for a board restart, another ticket or a pull request.
- A failed ticket says why in plain words, with one *Try again*.
- A merged pull request closes its ticket only when the teammate said that finishes the job.
- `⌘K` and the board search find words said in chats, words in any order, a pasted ticket ID and Chinese inside a sentence.
- *Done* counts every match of a search and shows when each ticket was finished.
- *Changes* on a phone is easier to read, and *Outputs* starts with the results.
- Undo a task's work also in a folder without version history.
- Plan usage lists which tickets and chats used each 5-hour session of the last 7 days.

### Teammates and AIs
- Teammates are shared across boards and keep their work and face when you change their AI. Choose who does each kind of task.
- Every teammate on a board shares one memory: short rules, facts opened when needed, and a clean-up you can undo.
- Update Claude, Codex, Gemini and Grok from the board. New models show up by themselves.
- Claude work can carry on with another signed-in account at the usage limit. Extra credit can be switched off.
- A board works fully with only Codex. Grok can watch alerts and do small jobs too.
- AIs on the board may now do most of what you can do there on any board, including deleting tickets, and are given advice in place of limits. Phone access, keys, sign-ins and connections stay with you.
- When you ask for the same way of working twice, the teammate offers to save it as a snippet.
- AIs can read and change automations, schedules, ticket files and settings.
- After macOS asks about data from other apps, the board offers *Full Disk Access* so it stops asking.
- The spending cap for each run is removed.

### Phone and alerts
- The phone has one Menu, with plan usage on top. Teammates' faces float over the board, and *Back* closes what is open instead of leaving the app.
- A switch hides the text of phone alerts, so a locked phone shows only that something needs you.
- Snooze for an hour, until tomorrow 9:00 or for a week. The page's sound plays only for urgent alerts.
- An alert opens the right ticket or question, and says which teammate it comes from.

### Fixed
- On a Mac where the board was installed but never started, the installer, `ckanban fix` and the watchdog now start it.
- The board comes back by itself after a restart on such a Mac.
- `ckanban fix` says when another program uses the board's port, and `npx ckanban` says *Done* only once the board answers.
- Schedules run once when the clocks change, and a schedule or one-time job tries again when the online copy can't be reached.
- A run that ends on a full disk finishes once there is room. Deleting a board stops its work first.
- Leftover working files of finished tickets are cleared by themselves.
- Mark done has *Undo* inside a ticket, and one press finishes only one ticket.
- Changing a setting no longer undoes what an AI changed meanwhile, and Cancel asks before typed words are lost.
- Many buttons, menus and pages fit better on phones, tablets and phones held sideways.

## [0.23.0] - 2026-12-19

### Linux and Mac
- The website installer waits until the board is ready before opening it at the configured address. If startup fails on Mac, it tells you where to find the log and how to retry.
- Installing or removing the Mac menu bar app leaves unrelated folders and links with the same name alone.
- Run ckanban on Linux (x64 or arm64). The installer sets up a systemd user service. Without systemd, run `ckanban start` in a terminal.
- On Mac, the menu bar app shows which runs need you or may be stuck. You can capture part of your screen from a message box.
- A checklist on a new board walks you through your first ticket and phone alerts.

### Choose who works on a ticket
- Pick Claude Code, Codex, Gemini or Grok for a ticket or quick chat. Set a default across boards and choose who handles tasks in Board settings.
- Give teammates their own name, face, instructions, model and effort. See what each has learned. Create a teammate from chat or use one for a schedule.
- Pause work to change teammates or hand the ticket to another AI. Mention a teammate with `@` for a second opinion while the original teammate keeps the ticket.
- See plan usage for each AI. With several Claude accounts, choose one for a teammate or switch when an account reaches its limit.
- Start a huddle when you want one. Search for teammates, adjust effort for this meeting and switch between Chat and Table. Automatic huddles and the Important star are gone. Use Pin to keep a card in view.
- Put shared project instructions in `AGENTS.md` so every AI gets the same rules.

### Follow the work
- Start a ticket with one note. Cards show a short update and a live plan. Open the ticket for the current step, time spent and task results with their authors.
- Switch to Office to see who's working at a desk, what's next and what shipped. Create your own board look or remove one with Undo.
- A run can split its own work into tasks. Follow them on the main ticket and see when the feature lands.
- Review a rough version before the details, set a command to check work before Done and undo a run even in a folder without version history.
- See warnings about overlapping edits, large changes and retired models. Review commands from the last run and track which line comments are fixed.
- Failed pull request checks go back for another attempt automatically. Runs focus on related tests by default.
- Try the result using the suggestion on the card. Check extra ideas individually or together, do them on this ticket or save them for later.

### Chat and search
- Search ticket chats with ⌘K and jump to the matching words. Ticket references in messages open the linked ticket.
- Open a quick chat from a floating teammate icon. Search past conversations by title or original message and review the draft before making a ticket.
- Zoom in on diagrams and photos. Teammates can send files directly to the ticket chat.
- Chat history stays on the board if an AI session is lost. Retrying a message keeps it in its original chat and preserves newer drafts and attachments.
- Ask a running teammate to update or move its ticket. Deletion still needs your confirmation.

### Browsers and connections
- Choose which Chrome browsers each board can use. Copy selected logins from Chrome, watch a task's tab and open a window to sign in when asked.
- Manage tools for different AIs and automations in one Connections list. Quick chats can use saved keys and ask you to connect a service.
- Give a remote agent its own key to use the board. Revoking a key stops the work it still owns, even after a restart. Jobs you took over keep running.
- Claude tickets can publish claude.ai artifacts by default. Turn this off in Board settings.

### Phone and alerts
- Open the board at your own web address with Cloudflare email sign-in, or keep using Tailscale.
- Catch up with a recap, swipe through the phone Inbox and get urgent task alerts right away. Telegram support has been removed.
- Phone chats leave more room above the keyboard. Back returns to the selected item in more views, and file controls are easier to tap.
- Failed searches and list loads show what couldn't be read. Retry without losing your place or overwriting edits in settings, schedules and chats.

## [0.22.0] - 2026-12-07

### Ticket chat
- The ticket chat looks like a chat app: Claude's replies and your messages sit in bubbles (quick chats too), and one round Send button turns into a soft Stop while Claude works.
- While Claude works, one typing bubble with the fox says what it is doing in plain words ("Looking through files", "Running the tests"). When the reply is done it folds into one "Did N steps" line you can open.
- Your sent messages show *Queued* and then *Seen by Claude*.
- When Claude waits on you, an amber "Claude needs you" bar shows the right button and any quick replies. Scrolled up, a small fox row above the message box shows Claude is still working.
- Quick reply buttons send at once when tapped, with no 5 second wait. Press and hold to edit one first.
- Task results in a feature's chat fold into one "Tasks" team message, with a face and colour per task. Problems and questions get their own message.
- Messages from other tickets and automations are tinted in the sender's colour, and messages from Claude sessions outside the board are labelled "outside the board".
- When Claude needs a service that isn't connected (Gmail, Linear and so on), the chat shows a Connect box. Connect signs in and Claude carries on by itself; Skip lets it continue without.

### Planning and starting work
- A proposed ticket now writes itself into the ticket, with *Undo* and *Restore original*; text you edited yourself is kept. *Start work* is the one button left, and it counts as the go-ahead for a plan.
- Starting work closes a huddle that asked to close. Finished huddles close by themselves after 10 minutes, never while one still waits on you.
- On a phone, the Chat tab's bottom bar shows *Start work*, *Mark done* or *Move to Done*.
- A one-question form sends as soon as you tap an option, and mockups show inside the form.
- Telegram alerts get *Mark done* (then *Reopen*), *Retry* and *Stop* buttons.

### Phone and alerts
- On a phone the board is the home screen; the Now tab is gone.
- A bell in the top bar counts only urgent alerts that still wait on you. The Messages page is now *Alerts*, with "Waiting on you" and "Handled".
- An alert clears by itself when you open its ticket, tap *Got it* or *Not urgent*, or when the ticket stops waiting.

### Boards
- The board picker (`B` or `⌘B`) lists your main boards first, with the rest folded under "Less used". Move a board there from its row's options. The header menu, `⌘K` and the `1`-`9` keys follow the same order.

### Tickets and tasks
- Tasks of a feature start on an instant copy of the feature's folder with its packages already installed, so they start faster and use less disk. Build output is freed when a run ends.
- A main ticket that runs schedules or automations stays in Done after you move it there. It comes back to Review only when a run needs you.
- Each task's report lists every check it was asked to run, and says why if it skipped one. The main ticket treats a skipped or failed check as unfinished.

### Learning from your corrections
- Lessons the board learned are cleaned up weekly: near-copies are merged, stale ones removed, and a board keeps at most 30.
- A lesson that only repeats instructions Claude already has is not saved. When the same mistake comes back, the existing lesson gets sharper (with *Undo*) instead of a near-copy being added.
- Unattended tasks only get the lessons that fit them.

### Fixed
- A run that has written its result but has a background watch still running ends within about a minute instead of hanging.
- If macOS can't start the board, a watchdog reloads it, and the page shows a "Restarting" strip meanwhile.
- With the notification helper off, a ticket's urgent alert now counts on the bell until you open the ticket.
- Long file names in phone step rows keep their end and file type ("a31de2…46701.jpg").
- The Team side panel tabs no longer cut off the Learned view, and on a phone the tab strip scrolls to the picked tab.
- A second board server on the same Mac (a test copy) no longer removes the temporary folders of the real board's live runs.
- Reading and updating claude.ai artifacts works again with Claude Code's newer read results.

## [0.21.0] - 2026-12-04

### Updates
- *Update now* on the board installs a new release with one click and shows its progress in the banner.
- After an update or `ckanban restart`, the board restarts at the first moment nothing is running, so no ticket gets cut off. A *Restart now* button restarts at once if you'd rather not wait.
- Updates are checked more strictly: the download must be signed by the ckanban release team, come over https and stay within a size limit.

### Tickets and tasks
- A ticket that splits work into tasks keeps short research notes, and each task reads them first, so tasks don't look the same things up again.
- A small job now runs as one Claude session from start to finish instead of a planner plus a task, so it costs less (in a live test a one-line change cost $0.32). You can still say "split it into tasks" or "do it in one session".
- When Claude's latest chat message waits on you, it can offer up to 3 quick reply buttons. One tap sends the reply, with 5 seconds to undo.

### Fixed
- Artifact updates finish again when Claude publishes them with its newer publishing tool.
- An automation check saves what it found before it marks itself done.
- If you already opened a ticket after its work was done, a new wait on it starts as opened and no longer sends you reminders.

## [0.20.0] - 2026-12-04

### Avatars
- Claude, you and every teammate can each pick one of 12 small 3D animals and a tile colour in a new avatar editor. The faces react to what is happening and follow your pointer, and fall back to flat animals where 3D can't run.
- Claude's fox sits on a light cream circle, so it stands out in light and dark.

### Chats and questions
- *Send anyway* on an old, long chat now carries on in that chat instead of starting a fresh one. *Send in a fresh chat* still starts fresh.
- Questions forms are smoother: from a preview you can go back to the chat or pick an answer right there, a chip shows when a form waits for you, a phone shows one question at a time, and your answers read more clearly.
- If you type a reply instead of filling in a form, the form closes and says so, and Claude asks again if it still needs the answers. A form that points to a missing mockup says it is missing.

### Tickets, jobs and schedules
- A scheduled or Ready run can move its own card to Done when it ends well, if its instructions say so.
- Deleting a ticket no longer cancels the one-time jobs it scheduled. The delete card lists them and offers to cancel them too.
- A feature plan marked stuck starts again by itself once nothing waits on you, so the red *Plan stuck* card only shows when you must act.

### Fixed
- A ticket whose pull request is merged stays out of Done while it still waits on you (questions, a form or a proposal).
- Opening a ticket settles the alerts sent before it, so reminders don't repeat them. The message page says when you opened the ticket, and Back from a notification returns to the page you were on.
- A failed command job from a deleted ticket still sends its alert, and the guard against endless job chains holds through deleted tickets.
- Clicking Chrome in the Dock opens your own Chrome again when a board browser is running in the background. Board browsers now run from their own copy of Chrome, made one at a time so browsers starting together don't spoil it.

## [0.19.1] - 2026-11-23

Version 0.19.0 was never published (its build failed); 0.19.1 is the same release.

### Faster, steadier board
- The board's server now runs as one native Mac program instead of on Bun. It starts faster, stays responsive on boards with thousands of tickets, and `ckanban update` swaps in the new program for you. Your data folder stays exactly as it was.
- Mac downloads are signed with an Apple Developer ID and notarized.

### Tickets and folders
- Tickets that work straight in a board's folder (no version history) now run at the same time. Cards that share a folder say so, and offer to turn on version history once those tickets finish. If you'd rather they take turns, turn on *One ticket at a time in my folder* in the board settings.
- When a planning chat gets long, work can start in a fresh chat from the final ticket (a tick box on the proposal card).
- Old planned tickets became main tickets with tasks, the one way to split work.

### Claude sign-in
- A strip warns you 3 days before Claude's sign-in runs out and turns red once it has. You can sign Claude back in from the board, also from your phone, in three steps. If Claude Code isn't installed, the strip says so and helps.

### Disk space and clean-up
- Copies of finished tickets are cleaned up in the background. Kept copies older than 3 days drop their installed packages (reopening the ticket installs them again), and a banner with *Free up space* shows when the disk is nearly full.
- Leftover copies from finished review huddles are removed, and each run gets its own temporary folder that is deleted when it ends.

### Browsers and phone
- A board browser is held only while a task is actually using it, and the Browsers window says who is using it.
- On a phone, a back swipe on the main screen asks you to swipe again before it closes the app.
- The ticket's tab bar stays visible while you scroll.

### Fixed
- With phone access on, a board run can no longer pretend to be you on the phone connection.
- Saved keys are masked in bug reports and in ticket text, and changing Claude's tools is limited to you.
- Setting up a ticket no longer freezes the board: setups show progress and stop after 15 minutes with no output.
- The key box stays open when you send a chat message.
- Board tabs keep getting live updates when the tab that relays them goes quiet.
- A pending restart no longer holds up your chat and waits at most 2 minutes.
- On a phone, the ticket header's status pill is no longer squeezed.

## [0.18.1] - 2026-11-15

### Fixed
- On a phone, *Move to → Done* now opens the next card of the same column, like on desktop, instead of staying on the ticket you just finished.

## [0.18.0] - 2026-11-15

### Features, tasks and sub-features
- **Main tickets and their tasks**: a main ticket is where you talk and decide; tool tickets in its family do the work, report back, merge into the main copy and land per milestone. Tasks start on their own as soon as they are ready, and the old family, build and board run limits are gone.
- **One card per feature**: tasks live in the main ticket's *Tasks* tab (newest first) and roll up to the main card, which says *Working* while any task runs, shows a failed task in red and counts tasks (for example *7 of 16*). Stop, Backlog and Delete act on the whole family. You can still show tasks on the board.
- **Where we are**: every feature has a pinned status with the next step first. Failed tasks say why with *Try again*, paused ones offer *Resume*.
- **Sub-features**: a piece of work can sit inside a bigger feature and keep its own card, chat and tasks. A task can also become its own piece of work.
- Claude can create a main ticket when you ask, gather existing tickets into it, and add new tickets to a feature from the New ticket form or *Make ticket*. A quiet *Part of* chip suggests a feature.
- Main tickets ask for a clear go-ahead before starting build or fix steps, and follow-up work on a finished ticket runs as a task instead of a new card.
- Steps that need you talk to you in the main ticket's chat, and *Needs you* rolls up to the main card.
- Claude can search and read earlier chat messages, and a long, cold main chat starts its next turn fresh from the status.

### Design system and look
- The whole board follows one design system (`design-system/kanban/MASTER.md`): board, cards, menus, chats, dialogs, settings windows, forms, empty states and toasts use the same colours, spacing, motion and layers in light and dark.
- Calmer UI everywhere: one style for buttons, banners and dialogs, dialogs centred on desktop, clear focus rings and bigger click areas.
- **Pin tickets** to the top of their column (shown as a dark card).
- **Done column**: Done starts folded and loads 20 at a time, keeps its final order on first load, and marking a ticket done opens the next card of the same column.
- **One-tap status pill** under the ticket title.
- Full keyboard control with honest key hints, plus quick chat keys (⌘⇧O new chat, O, comma and period, M).

### Avatars and Claude's name
- Animated, customizable avatars for Claude and every teammate: hair, hats, accessories, eye styles, cat, bear, alien and ghost faces, face details and backgrounds. Tap Claude's face in a chat to edit it.
- Give Claude a name on the board: chats say "*Name* is thinking…".

### Chats
- Quick Claude chat as a light, resizable side panel beside the board; the side panel column on the right replaces the bottom panel.
- Messages show the time sent, with *Copy*, *Fork from here* and *Undo rewind*. The chat follows new messages and shows a *New messages* button when you scroll up.
- A *Context* panel and ring show how much Claude is holding in mind, checked after each run.
- Answered question cards show the questions, answers and details. *See what Claude needs* jumps to Claude's latest question.
- Shorter, easier-to-read replies. Pick model and effort in the New ticket form.

### Phone
- Phone-friendly board: one search button that also filters, five column tabs that fit, a title header with the status in words, a details sheet, tabs that fold on scroll, a two-row message box and a *Your turn* bar.
- Phone *Tasks* tab, *Model and effort* sheet, stacked squad cards, a phone layout for the Automations window, and 44px tap targets everywhere. Back closes the *More* menu and the top window.

### Board browsers
- Name each Chrome and pick which one runs use, per board and per task.
- The board can start its own Chromes per set of logins, with a one-page *Browsers* window, a real sign-in check, one urgent alert when a login runs out, and sign-in from the phone.

### Schedules and automations
- Claude can create, change, pause and run schedules and one-time jobs from any chat or run; deleting a schedule asks you on a card.
- The *Schedules* window has On, Paused and Finished sections with a switch per schedule.
- Schedules and automations can put each run or new ticket in a feature as a task, and scheduled runs can reopen a Done main ticket. Automation items about the same thing go into their existing ticket.
- The Automations window is redesigned: list and tabs on desktop, list then detail on phone.

### Helper, messages and Telegram
- The helper uses one voice for notifications and is loud only when urgent. Summaries are short, grouped by board, at most every 3 hours. A new *Messages* screen has *Needs you*, *All*, *Summaries* and *Kept quiet* tabs.
- Telegram gets only urgent alerts and their reminders. Replies go into the ticket's chat, question forms can be answered with buttons, and other text goes to a front desk chat that asks for *Confirm* before any change. Telegram has an off switch, `/lock`, *Pause* and *Unpair*.
- Claude can suggest a helper alert rule on a card; only your tap on *Add* saves it.
- **Key paste box**: when Claude needs an API key, you paste it in a box; the board keeps it per board and backs up files before writing a key into them.

### Huddles and squads
- **Squads**: save a huddle that worked and run it again on any ticket, including a built-in *Plan critique* squad.
- Huddles have no message limit (the budget is the only brake), cleaner bubbles on phone and desktop, and cards show a blue working line while a huddle runs.

### Speed on big boards
- The board stays responsive with thousands of tickets and long chats and logs: logs and transcripts are read in small pieces, the board loads right after a restart, many open tabs share one live connection, and the Inbox skips Done tickets.
- Fewer usage rate limits and no run caps. Per-board task models, including Fable.

### Other fixes
- A sent message no longer sticks on "sending".
- A run that fails to start no longer leaves a ghost run, and Stop clears a run with nothing behind it.
- A main ticket in Done moves to Review when you write to it.
- *Move to Done* asks only when a task is unfinished.
- An automation check that calls no tools no longer locks it out of every tool.
- The *Tasks* tab badge counts tasks the same way as the status, and tasks in Review show *In review*.

## [0.17.0] - 2026-11-04

### Added
- **Proactive check-ins**: *Schedules* has a setup chat with ready-made guides (message catch-up, meeting prep, or your own) that creates a quiet schedule. A quiet schedule leaves only one line in its history when nothing needs you. Schedules can pick a model, and the list shows each one's spend over 7 days.
- **Tools for one board only**: in *Connections*, a tool can be added for this board only, so other projects stop loading it. Tools can move between one board and every project.
- **Pick claude.ai connectors per board**: Board settings choose which claude.ai connectors the board's runs get (all, none or only some). Runs also leave out Claude Code tools they never use, so they start lighter.
- **Fresh chat for old tickets**: instead of a countdown, an old ticket chat shows what the next message will re-read, and the first Send asks once: send anyway, or send in a fresh chat that starts with the ticket, its last result and recent comments.

### Changed
- **Shorter replies**: Claude's replies, summaries, question forms, notifications and drafts lead with the answer and keep to a sentence or two unless you ask for more.

### Fixed
- The *Changes* tab compares a ticket with the version its work started from, not always the board's main version.
- A proposed-ticket card stays marked as created after the ticket is renamed or started, and clicking *Create* again can't make a duplicate.
- The old-chat note gets the cost of the next message right after a chat switches to the shorter 5-minute cache.
- The board uses much less CPU while idle (about 0.7% of one core, down from about 4%).
- Phones: the ticket's top bar shows one status button instead of two cut-off ones.

## [0.16.0] - 2026-11-02

### Added
- **Rewind a ticket chat**: hover one of your messages and click *Rewind* to go back to before it. If the folder has version history, *Rewind chat and files* also puts the project files back; *Chat only* keeps them. Your message goes back into the chat box.
- **Move a Backlog ticket to another board**: *Move to board…* in the ticket's menu sends it to that board's Backlog with its title, description and tags.
- **Shared devices only while used**: tickets that share a device (a WhatsApp Web tab, a phone, an emulator) now run side by side and take turns only on the device itself. More, *Devices* lists the devices, who uses each and who waits, and lets you free one. Cards show *Using X* or *Waiting for X*.
- **Ultracode**: a switch next to the effort level (Board settings, a chip on the ticket, or `/effort ultracode`) that lets work runs start Claude Code workflows with many helper agents. The chat shows a workflow as one live block with progress, time, cost and a row per helper, plus *Stop workflow*. A run's spending cap also counts what the helpers spend.
- **Cold chat note**: a long ticket chat shows how long Claude keeps it ready, then says when the next message has to read the whole chat again and what that costs.
- **Theme choice**: System, Light or Dark in the menu.
- Product Hunt badge on ckanban.dev and in the README.

### Changed
- **Easier to read**: text and buttons are readable in light and dark mode, search and inputs show a clear focus ring, and emoji icons became line icons. Text sizes, corners and shadows follow one scale.
- **Inbox puts what Claude waits on first**, then what is ready to check; items older than a week fold away with *Snooze all*. Clearing a row can no longer hit the next row's button by mistake, and *Mark done* on another board gets Undo.
- **Cards read at a glance**: only new urgent items pulse, running cards are calm blue with the time since the last step (amber after 3 quiet minutes), Done cards are quiet, and cards show at most two extra chips. Cards that Claude moves glide to their new column. A finished run flashes ✓, ✕ or ! once.
- **Your turn takes you to the task**: the main button opens the questions form, proposal or plan that needs you. A proposed ticket already on the board counts as handled, and a huddle idle for 2 hours asks if it has finished. The ticket panel shows tabs only when they have something in them.
- **Shorter dialogs and plain words**: *New ticket* has one main start button and *Save for later*; *New board* asks only for folder and name, with the rest under *More options*. Technical words were replaced across the app.
- The board shows grey placeholder cards while loading instead of an empty board. Run count and usage share one status pill, and the header fits at every width.
- Phones: bigger tap targets, and *Team* replaces *Schedules* in the bottom bar (*Schedules* moved into More).
- Keyboard and screen readers: one Tab stop per card, and screen readers hear each card's status.
- While Claude works, the chat shows one live status line with the right step number and a timer for the current step.
- When you agree in a Planning chat to change a ticket's own finished work, Claude starts that work itself. The status menu no longer has *Queued*; picking *In Progress* queues the work.
- Plan reviews read the proposed tickets themselves, and a fresh helper checks proposed tickets for unclear parts before they are shown.

### Fixed
- **Much faster board**: the board loads fast again, also right after a restart (from several seconds to under one), no longer freezes after a restart, and stays responsive while several tickets run. It uses less memory and reads long chats in small pieces.
- The usage panel said "Token expired" when an old Claude login was also saved on the Mac.
- A folder can have only one board, and uninstalling also turns off phone access and removes the board's MCP links.
- Rewind cleans up its saved copies when a ticket is deleted or done, stays fast on big projects, and refreshes the Changes tab.
- *Move to board* sits with the other ticket actions.
- The release workflow can be re-run to publish only the npm installer.

## [0.15.0] - 2026-10-29

### Added
- **Install with npx**: `npx ckanban` installs the Mac app (checked against the release checksums) and opens the board. Needs only Node.
- **Website**: ckanban.dev, with an animated board, and the short install line `curl -fsSL https://ckanban.dev/install | bash`.
- **Safety, privacy and cost FAQ**, linked from the README.
- **Ticket families**: link related tickets ("part of"), see the whole family as a tree in the ticket panel, and get a suggested parent for new tickets. A ticket under the wrong parent can be moved.
- **Tickets can manage other tickets**: a ticket's run can comment on, create, edit, move, message and stop other tickets on its board when its task calls for it. Every change is logged on the changed ticket. Deleting stays with you.
- When you ask in a ticket's chat, Claude can also change tickets on another board.
- **The board learns from your corrections**: when you correct the same thing on more than one ticket, it saves a board rule that every later run follows. Huddle notes are tidied weekly. Team, Learned shows every change, with Undo.
- **Several pull requests per ticket**: a ticket keeps all its PRs and moves to Done once all are merged or closed. A huddle reply that opens a PR now saves it on the ticket.
- The ticket sidebar can be resized.

### Changed
- **Friendlier chat with Claude**: avatar and name line, replies grouped into turns, tool steps folded into one line, and a live row that shows what Claude is doing.
- "Say it simpler" keeps bold, short lists and paragraphs.
- **Clearer first install**: when Claude Code isn't installed or isn't signed in, the board, its runs and the installer say what to do in plain words. The first screens say "a copy per ticket" and "this folder" instead of technical terms.
- The board finds Claude Code wherever it was installed (for example with nvm), also when it was installed after the board started: reloading the page is enough.
- On a new Mac without Apple's developer tools, the board treats git as not installed: tickets edit the folder directly, and the "install developer tools" pop-up no longer appears from the board.
- An Apple Silicon Mac gets the native app even from a Terminal or Node running in Intel mode (Rosetta).

### Fixed
- Connections sign-in now opens the sign-in page every time, and a failed sign-in no longer looks connected.
- A message with a picture was shown twice in the chat, and the chat could scroll the page past the panel.
- A merged pull request moved a card to Done while its huddle was still running.
- Phones: the ticket header fits, a phone that stopped getting notifications signs up again (and you are told), and finished tool rows show their output.
- Closing the ticket panel always returns to the board, also after opening a ticket from inside another.
- Opening the board no longer shows "board ... not found" when the board you used last was deleted.
- The installer's last lines were wrong when it didn't start the background service or when `ckanban` wasn't on your PATH yet.

## [0.14.0] - 2026-10-25

### Added
- **Ask Claude without a ticket, on your phone too**: phones get an *Ask* tab in the bottom bar. On a computer, the *Claude* button opens the same chats as bubbles, with a list of past chats. Chats are kept, so you can reopen one, rename or delete it, and carry on from phone or computer. *Make ticket* turns a chat into a Backlog ticket that continues the conversation.
- **Tags filter**: a *Tags* chip next to *Has PR* lists the board's tags with how many tickets have each. Tick the ones you want. On a phone it opens as a sheet from the bottom.
- When you ask in a ticket's own chat, Claude can move that card to Done, Backlog or Ready.
- Resume a paused huddle with +$5, +$10 or +$20.

### Changed
- **Bottom panel shows one thing at a time**: the top buttons are now *Terminal*, *Files* (`F`), *Claude* and *Team*, and each opens just that. Click another to switch, or the lit one to hide it. Each keeps its own height. Huddles moved into *Team*, and the *Team* button shows how many huddles are live.
- The old terminal-style Claude tab is replaced by the saved chats. You can still run `claude` in the Terminal.
- Picking several tags now shows tickets with any of them, not only tickets with all of them.
- Sending a message on a Backlog card moves it to Planning.
- On a phone, menus open as a sheet from the bottom, the ticket header stays on one row, and the app icon and opening screen look right on the home screen.
- In a huddle, scrolling down shrinks the ticket header to one line. A paused huddle shows a small folded box where the message box was, with *Summary*, *Close* or *Resume*.

### Fixed
- A long Claude reply could vanish from the chat while Claude was still using tools.
- A huddle started from a Done ticket's chat closed at once. It now keeps running, and the card waits in Review.
- A huddle's budget counted the ticket's earlier chat spend, so it could stop on its first reply.
- Long words in the chat or huddle no longer push the page sideways on phones.

## [0.13.0] - 2026-10-25

### Added
- **Model and effort per ticket**: pick the model and reasoning effort for one ticket, next to its tags. Boards also get a default effort.
- **Automations**: turn Linear issues, or new items from any service a small check script can read on a timer, into tickets by themselves.
- **Huddles with a lead**: a lead hands out the work and collects the results, and the ticket's Claude waits until it is needed. Helpers can change files in their own copy and hand the changes in.
- Ask for a huddle in a ticket's chat and it starts. In Planning, ask for a review of the plan before any work starts.
- Claude can send you a phone notification in its own words when it still needs your answer.
- The Mac stays awake while runs, chats, huddles or scheduled jobs are working.

### Changed
- **Ticket page**: the whole title always shows, on its own line under the buttons. Tags, model and effort share one small row. On a phone the Move button shows the current column, the Ticket tab is tighter, and the tab bar fades at the edge when more tabs are hidden.
- File names in chats and descriptions are underlined links instead of boxes, and long paths wrap neatly.

### Fixed
- Pressing Esc while editing a ticket's title saved the edit anyway; it now throws the edit away.
- A message you sent no longer shows twice while Claude is replying.
- Long links, paths and code wrap on phones, and the Move menu shows every column without scrolling.
- A huddle that runs out of budget after its work is done points you to Close instead of Resume.
- Connections always shows the Board column.
- Phone access finds Tailscale when the board runs in the background.

## [0.12.0] - 2026-10-18

### Added
- **Follow-ups**: when work waits on something outside (an email reply, a person, a deploy), Claude sets a time to come back to the ticket by itself, or you ask it to ("check for a reply every morning"). The card shows *Follows up tomorrow 09:00*, with the note, history, cost, *Follow up now* and *Stop following up*. A message you type stops it.
- **One-time scheduled jobs**: Claude (or you) can start a ticket or run a command at a set time ("post this Tuesday at 22:00"). *Schedules* opens on an *Upcoming* list with *Run now*, *Change time* and *Cancel*, and the ticket that scheduled them shows *⏰ N scheduled*. A job that runs late still starts and is told how late it is.
- **Tags**: short labels on tickets, shown as colored chips. Click a chip or type `#tag` in search to filter the board. Schedules tag their tickets, and Claude can suggest tags that you keep or drop.
- **Attach any file**: PDF, Word, Excel, PowerPoint, text and code files (up to 25 MB), not just images, in ticket descriptions and chats. Claude gets the files and knows how to open them.
- **PDF preview** in the Outputs tab, on phone and desktop.
- **File names in chat open with one tap**: a file Claude mentions opens in a full-screen viewer (Markdown, images, PDF and web pages previewed). Files Claude asks you to review are also copied to Outputs.
- **Phone notifications from the board itself**: turn them on in *Notifications → This phone*, no extra app needed. Tapping one opens the ticket. On iPhone and iPad, add the board to the Home Screen first; the board shows how.
- **Works without git**: a board can be a plain folder. Runs edit the folder in place, one ticket at a time, and list what changed. New board and Board settings offer *Turn on version history* to keep a history of changes.
- **Workspace setting** per board: a separate copy of the folder for each ticket (default), or work straight in the project folder.
- **Help me understand** menu in the ticket header: *What happened while I was away?* and *Explain the changes* answer as cards in the chat, without touching the ticket's session.
- **Learn from this ticket**: after you corrected Claude on a ticket, it suggests up to 3 lessons. Add one to the project's rules, turn it into a ticket, or dismiss it.
- **Say it simpler** under Claude's replies rewrites the reply in plain words.
- Runs and Planning chats start with a short brief of related past tickets on the board, so Claude doesn't redo or undo earlier work.
- Planning and Backlog chats can do things outside the project when you ask (call a service, use the browser, run a command). They still don't change the project's files.
- New huddle teammates: *blast-radius* (what else a small change can break) and *breaker* (tries to break risky logic). The review for ⭐ Important work checks the blast radius.
- Phone *More* menu shows your Claude plan usage with reset times and today's spend.
- *Copy text* bar under grey text boxes in the chat.
- Outputs tab: a *Links* section with the ticket's claude.ai artifacts and share links, and a ↗ artifact chip on board cards.
- Huddle teammates get the ticket's description, show how full their conversation is, and their cost counts in the ticket's spend.
- Huddle sidebar: each participant on its own readable rows, and you can drag the sidebar wider.
- New shortcuts: in the New ticket dialog `⌘S` creates in Backlog, `⌘I` switches mode, `⌘D` stars. In the ticket panel `S` stars, `M` moves, `[` `]` switch tabs, `⌘.` stops Claude.

### Changed
- **Huddles run after the main work.** A huddle you want goes into the ticket as a *Review huddle* section; the run does the work first, then starts the huddle itself, even with Auto huddles off.
- Auto huddles start only for real risk (security, data or payments), say which one, and use a team picked for the change.
- A new requirement on a ticket in Review or Done becomes a linked **add-on** ticket, so the original keeps its title and description.
- Each ticket's copy starts from the latest version others have shared, and project dependencies are installed only when Claude needs them, so writing and question tickets start at once.
- Run summaries and replies use plainer words, and Planning plays back the goal before proposing a ticket.
- Sharing claude.ai artifacts no longer needs tmux.
- Phones: *Photo* opens the gallery straight away, with a paperclip for other files. A *Ticket* tab shows and edits the description. Outputs open in a full-screen reader. Toasts are a light card at the top with a clear *Undo*; swipe to dismiss. Full output file names, a bigger huddle chat and slimmer message boxes.

### Fixed
- A message stopped before Claude read it comes back unsent (Send, Edit or Discard) instead of sticking in the chat.
- A ⭐ before a title marks the ticket Important, and planners can mark proposed tickets Important.
- Connections shows a claude.ai connector as needing login when Claude sessions can't use it, and the Connections window works on phones and shows added or edited servers right away.
- On the Mac, notifications open the ticket when clicked, through the browser, instead of a macOS banner that opened Finder.
- A ticket with very large output folders no longer freezes the browser.
- Phone access says when Tailscale is off on the Mac instead of showing a green *On*.
- On phones, Enter in chat boxes adds a new line and the Send button sends. The message box uses the full width, its hint fits, and it grows line by line. Web pages in Outputs made for a desktop fit the screen. The description box has *Image*, *Snippet* and *Skill* buttons.
- Huddle proposals keep the budget Claude was asked for.
- Huddle teammates no longer fail to start in projects with checkout hooks (such as husky).
- *Mark done* moves to the next ticket at once, and closing the panel meanwhile no longer reopens it.
- The test suite runs in about a minute instead of four and a half.

## [0.11.0] - 2026-10-11

### Added
- **Phone access** over Tailscale: `ckanban remote on` (or ⋯ → Phone access, with a QR code) opens the board on your phone, on your tailnet only. Phones get their own layout: a *Now* home with what needs you, a bottom tab bar, one column at a time, and an installable app.
- **Notifications** when a ticket needs you, sent to ntfy, a webhook or a macOS banner, with a link straight to the ticket. Set them up under More → Notifications.
- **Inbox triage**: *Mark done*, *Snooze (1 day)* and *Answer/Open* on each entry (keys `d`, `s`, `Enter`). A snoozed entry comes back when the time runs out or the ticket changes.
- **Cost at a glance**: `$` on running and review cards, today's spend across all boards in the header, live costs for huddle agents, and a spending cap per run (per board, with a per-ticket override). A run that hits its cap waits in the Inbox with *Continue with +$Y*.
- **Resolve conflicts** button next to a PR's conflict chip: Claude rebases onto the base branch, resolves the conflicts, runs the checks and pushes.
- **Image** button in the description, chat and bug report boxes, to pick photos on phones.
- First run: the New board dialog opens by itself, and a read-only sample ticket is offered after your first board. Downloads from `install.sh` and `ckanban update` are checked against the release's SHA256 checksums.
- Auto huddles use the budget a ticket asks for (up to $100).
- *claude.ai artifacts* is now a board setting (off by default).

### Changed
- Removed the unused ticket-to-ticket question tools, which makes run prompts shorter.
- The ticket drawer shows the *Needs* editor only once a ticket has needs.
- "Profile" is now called "board" everywhere in the UI.

### Fixed
- Huddles in a repo with no commits yet: every teammate failed at start. They now work in the board's folder.
- A huddle teammate that fails to start shows the reason in the participant list and posts it in the huddle, instead of just "failed".
- The huddle tab on phones scrolls and fits the screen.
- The phone *Now* view shows the board you're on.
- A planner's chat can tidy up a finished plan's tickets when you ask.

## [0.10.0] - 2026-10-11

### Added
- **Huddles**: several Claude sessions work one ticket together in a shared room. The ticket's own session is `@main`; teammates (reviewer, QA, engineer, security, researcher, ux-critic, facilitator, ...) are woken by `@tags`, post findings and report back. Claude proposes a huddle as an editable card in the chat; the **Huddle tab** shows the live feed, roster with status and cost per agent, pinned findings, a pinned brief and a composer with `@` autocomplete.
- Huddle safety: a budget per huddle (default $20, Resume adds more), message and loop brakes, read-only teammates working in a snapshot of the committed code, and only you can close a huddle.
- Click a huddle participant to watch its own Claude session, read-only, next to the feed.
- Switch between a ticket's huddle rounds; each huddle gets its own summary.
- Teammates propose lessons when they finish; you review them in the **🎓 Learnings** drawer and save them as notes that every future teammate of that role gets.
- Whole-huddle templates (roster, rounds, budget, report format), including a built-in *Design review*.
- **Auto huddles**: in unattended runs, Claude starts a review huddle on its own before landing important or risky work, fixes the MUST findings, gets a re-check, then lands. Mark a ticket **⭐ Important** (new-ticket dialog, ticket header, or ask Claude) for the bigger review roster. One auto huddle runs per board at a time; others wait for the slot and resume on their own. Turn it off in *Board settings → Auto huddles*.
- Huddle badges on board cards and a *Huddles* list in the dock.
- **Team tab** in the dock (header *Team* button or `T`): every teammate with its prompt, notes, usage and recent huddles, plus templates and notes for all roles. Teammates and templates can be saved for all boards or just one, and *Start huddle* starts one from there.
- **Claude proposes new teammates** as a card in the chat; save it with one click, or edit it first.
- New built-in teammates: researcher, ux-critic and facilitator.
- **Review cards show PR checks**, conflicts and comments. The ticket's PR box lists every check, *Send failures to Claude* sends the failing logs, and **Merge & done** squash-merges a green PR and moves the card to Done.
- **Spend limit**: a run that hits the Claude usage limit shows *Limit hit · continues at 4:00* and continues by itself when the limit resets (or click *Continue now*; you can turn auto-continue off per ticket).
- **One-click recovery**: *Start fresh session* when a ticket's session is lost (same worktree and branch), or *Take over here* when the session is open in a terminal.
- **Edit chat messages** Claude hasn't received yet (waiting for a run slot, a restart, or left unsent by Stop); `↑` in an empty box edits the last one.
- **Apply & start work** on proposal cards applies Claude's ticket and starts it in one click.
- Planning chats can move, edit, create, comment on and stop other tickets on the board when you ask; deletes go through a confirm card.
- `⌘K` also finds tickets by their description, last result summary and PR number, with a snippet of the match.
- A finished plan offers *Move to Done* and *Add more tickets* instead of Start work / Start plan.
- The Inbox shows how long each ticket has been waiting.
- Type `/` in a ticket description to insert a skill or command; known ones show as chips.
- Hold `⌘` for key hints in dialogs too; `R` refines a Backlog ticket.

### Changed
- Cards, counts and the Inbox use one "needs you" rule; a ticket whose huddle is working no longer shows *Blocked*.
- The header's running pill counts every active run, chat replies and huddle teammates included.
- The *Has PR* filter only counts open PRs.
- Huddle roles and templates moved from Board settings to the Team tab. Board settings is titled *Board settings · <name>*.
- Claude's questions form takes any number of questions with up to 8 options each.

### Fixed
- `1`–`9` in the board switcher picks that board instead of searching for the digit.
- The chat no longer says *Moved to Planning* when a reply was blocked and the card stayed put.
- Huddle messages show as huddle blocks in the host ticket's chat, not as your own messages.

## [0.9.0] - 2026-10-08

### Added
- **Keyboard control in the ticket panel**: `⌘⇧Enter` does the ticket's next step (apply Claude's proposal, then Start work, or Mark done in Review); `↑`/`↓` or `J`/`K` switch tickets; `E` edits the description, `Esc` cancels and `⌘Enter` saves.
- **Hold ⌘** (Ctrl on Windows/Linux) to see key hints on the buttons in the ticket panel and on the board.
- `Enter` confirms the *Start work?* and *Branch* dialogs.

### Fixed
- Previous / next in the ticket panel stays in the ticket's column, and marking a ticket Done moves on to the next ticket in that column.
- Links in the chat, descriptions and outputs open in a new tab instead of replacing the board.
- A ticket whose PR is merged stays in Review while it still waits on you (questions, a proposal or proposed tickets).

## [0.8.0] - 2026-10-08

### Added
- **Changes tab**: review a ticket's diff in the board (file tree or list, unified diff), comment on lines and send all comments to Claude as one message.
- **Worktree setup**: each new worktree gets your git-ignored `.env` files copied and dependencies installed before Claude starts. Both are auto-detected from your folder (*Board settings → Worktree setup*), with an optional cleanup command.
- **Prompt snippets**: save text you reuse under *⋯ → Snippets* and insert it with `@name` in the chat, new-ticket and description boxes.
- **⌘K command bar**: jump to any ticket on any board, any board, or run an action.
- **Subagents in the chat**: agents Claude launches show as rows with live status, their steps and result.
- **Slash commands in the ticket chat**: type `/` to pick a Claude Code command; only commands that can run headless are offered.
- Click a tool call in the ticket chat to see its full input and output.
- This changelog, also used as the release notes.
- `Shift+Enter` makes a new line when running `claude` in the embedded terminal.

### Fixed
- Switch boards with plain `1`–`9` instead of `Alt+1`–`9`.
- Copying non-ASCII text from the dock terminal pastes as UTF-8 instead of Mac Roman.
- A run whose Claude session was never saved starts a new session instead of failing every time.
- Reopened Done tickets get their worktree back; leftover worktrees are cleaned up on start.
- Finished chat replies no longer show twice under the *Moved to Planning* box.

## [0.7.0] - 2026-10-07

### Added
- Claude in Chrome in every board run and planning chat.
- Keyboard shortcuts to switch boards, select cards and mark tickets done (`?` lists them).
- Planner tickets control their children on request, adopt existing tickets, and respect exclusive resources (*Needs*, e.g. `emulator`).

### Fixed
- Chat replies that resume work respect the board's max parallel runs.
- A streamed chat reply no longer vanishes before its saved copy loads.

## [0.6.0] - 2026-10-06

### Added
- Branch a ticket into a new one with a copy of its conversation and code.
- Per-ticket Claude usage tab (≈% of the 5h window, cost, tokens).
- Share menu for output files, share links and file cards in the chat.
- Planning chats can read, update and publish claude.ai artifacts.
- New name and logo (ckanban), leaner header, image-first README.

### Fixed
- Runs stay alive while Claude waits on background tasks.

## [0.5.0] - 2026-10-05

### Added
- HTML mockups in planning, with feedback through the chat question form.
- Planning questions and ticket proposals via MCP tools; Review/Done chats can propose follow-up child tickets.
- Tickets can ask another ticket's Claude a question and get the reply.
- Outputs tab with folder sidebar, filter and image preview.
- New ticket dialog with *Start planning* / *Start now*; Ready merged into In Progress as a queue.
- Claude plan usage (5h / weekly %) as a header pill.
- Resizable ticket sidebar, session menu, wider profile switcher with letter avatars.
- Shows when a pending restart is holding runs.

### Fixed
- Chat replies cut off by a daemon restart resume; restart waits for active runs.
- Stale "Plan stuck" cleared; the plan has its own tab.
- Ticket drawer sizing (never wider than needed, can be dragged wider again).

## [0.4.2] - 2026-10-02

### Fixed
- Blank board on load when no ticket is open.

## [0.4.1] - 2026-10-02

### Fixed
- Drawer prev/next keeps the order from when it opened.

## [0.4.0] - 2026-10-02

### Added
- Plans: a planning chat proposes child tickets as cards, and the planner runs them unattended in dependency order.
- Drawer prev/next navigation, multi-line answers, full-height outputs.

### Fixed
- Planner wake-ups keep the planner's column and its own PR link.
- API connection retries show on the card instead of a frozen step.

## [0.3.0] - 2026-10-01

### Added
- Report ckanban bugs as GitHub issues from the board, ticket chat, MCP and CLI.
- MCP schedule tools so Claude can create and manage schedules.
- Calmer cards with one spinner, readable activity and live run time.

### Fixed
- Closing a ticket keeps its board; replies show as normal chat messages.
- Quick Claude chat is dark, fits the dock and knows the board.

## [0.2.0] - 2026-10-01

### Added
- Claude Code / Codex can manage the board via `ckanban mcp` and the `ckanban ticket` CLI.
- Quick Claude chat in the dock (no ticket needed), opened from the header's Claude button.

### Fixed
- Runs are never blocked by repo setup: base branch recovered, plain folders and empty repos work.

## [0.1.0] - 2026-10-01

First release.

- Kanban board per folder where a headless `claude -p` session works each ticket in its own git worktree and opens a PR; merged PRs move the card to Done.
- One terminal-like chat per ticket: refine in Planning with a question form, steer mid-run, follow up in Review.
- Link existing Claude Code sessions to tickets; live replies; "Need you" inbox across boards.
- Paste or drop images into descriptions and chat.
- Terminal & file explorer panel, Connections panel for MCP servers, scheduled tickets on a cron, claude.ai artifacts from runs.
- Standalone binary, installer, `ckanban update` and a background service that starts at login.

[0.24.0]: https://github.com/leoawesome/ckanban/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/leoawesome/ckanban/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/leoawesome/ckanban/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/leoawesome/ckanban/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/leoawesome/ckanban/compare/v0.19.1...v0.20.0
[0.19.1]: https://github.com/leoawesome/ckanban/compare/v0.18.1...v0.19.1
[0.18.1]: https://github.com/leoawesome/ckanban/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/leoawesome/ckanban/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/leoawesome/ckanban/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/leoawesome/ckanban/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/leoawesome/ckanban/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/leoawesome/ckanban/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/leoawesome/ckanban/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/leoawesome/ckanban/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/leoawesome/ckanban/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/leoawesome/ckanban/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/leoawesome/ckanban/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/leoawesome/ckanban/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/leoawesome/ckanban/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/leoawesome/ckanban/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/leoawesome/ckanban/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/leoawesome/ckanban/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/leoawesome/ckanban/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/leoawesome/ckanban/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/leoawesome/ckanban/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/leoawesome/ckanban/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/leoawesome/ckanban/releases/tag/v0.1.0

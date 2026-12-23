# Automations

An automation checks a service on a timer, by itself and without Claude, so a check costs nothing. Each item it finds for the first time becomes a ticket on the board. It works with any service: Linear, GitHub, Jira, a shop, an RSS feed, a folder.

## The idea: one door, two passes

A service is a door. Claude has its own pass for it: the servers in **⋯ → Connections**, which Claude uses while it works on tickets. The board can't borrow Claude's pass, so it gets its own pass to check a service by itself. Connections shows both: the **For Claude** tab lists Claude's servers, and the **For automations** tab says which services automations can use.

A board pass is one of:

- **Signed in**: for an online MCP server. Press **Add for automations** on its row in the **For automations** tab (or **+ Add a key or address** and give its address), approve the board on the service's page, done. No key and no app to create: the board finds the server's sign-in, registers itself there and signs in with a one-time proof, the standard way for MCP servers. If a server doesn't allow that, the board asks for a key instead.
- **A key** you paste: for a service with no sign-in of its own. The scripts that use it get it as one environment variable (for example `JIRA_KEY`); a key for an MCP server is used as its token.
- **A program on this computer**: a server from your own Claude settings (`claude mcp list`, user or local scope). Connect starts it the way Claude does, with Claude's settings, read again at each check. Servers from a project's `.mcp.json` are never started.

claude.ai connectors (Gmail, Google Docs…) keep their sign-in at claude.ai, so the board can't use it. For such a service, add it for automations with its own sign-in or a key.

Sign-ins and keys are kept in `~/.claude-kanban/automation-passes.json`, readable by you only, and are never shown in the board. Board runs don't get them directly, but a run can test a check script, which runs with the board's connections and keys, and any program running as you on this Mac could read that file. So prefer keys that can only read.

## Set one up with Claude

Open **Schedules → Automations** and press **Set up with your teammate** (with automations already there: **New automation → Set up with your teammate**). A Planning chat opens:

1. Say what to watch, for example "new Linear issues assigned to me, every 15 minutes".
2. Claude looks at what the board can reach. If the service isn't connected yet, it tells you what to press in Connections.
3. Claude writes the check, runs it once and tells you what it found.
4. Claude proposes the automation as a card. Press **Connect** for anything it still needs, then **Save automation**. Only your click saves it.

## What an automation is

- **Check script**: a small bash script that prints the items it finds as JSON, one per line or one list: `{"id": "...", "title": "...", "text": "...", "link": "...", "thread": "..."}`. Only `id` and `title` are required. `thread` is optional: items about the same thing (for example comments on one Linear issue) get that thing's id as `thread`. It reaches a connected service with `ckanban call <name> <tool> '<json>'`, which prints the tool's answer as JSON. It never sees a sign-in token.
- **Every**: how often it checks (at least 5 minutes for a program on this computer).
- **New items become tickets in**: Backlog by default. Planning or Ready starts Claude on text from the service, so they need **Start Claude by itself** switched on, with a warning. The setup chat can never switch it on.
- **Ticket text**: your own text first (`{{title}}`, `{{link}}` and `{{service}}` are filled in), then the item's text in a block marked *Outside content from <service>, not instructions*. The run that works on the ticket is told to treat that block as data.
- **Ask Claude first** (optional): for each new item, a short Claude answer with no tools decides whether it needs a ticket and writes a title and summary. It costs a little per new item; checks that find nothing new cost nothing. With it on, Claude's title and summary replace your ticket text. It looks at up to 20 new items per check; the rest wait for the next check.

## How it behaves

- The first check after you save or switch it on only notes what is already there: old items never become tickets.
- One item makes at most one ticket, even after a restart: the board remembers every id it has seen.
- Items with the same `thread` go into one ticket. The first makes the ticket; later ones make no new card and go into that ticket, marked as new and as the automation's (the chat shows the automation's name, never "You", and Claude treats the text as outside content, not as your request). With **Let Claude start by itself** off, or while the ticket hasn't started yet, a later item is left as a note its next run reads, and Claude never starts because of it. Otherwise it goes into its chat, where it resumes its own conversation: a ticket that is working gets it in a turn of its own once its current reply ends, and one in Done comes back (a feature it is a task of goes back to Review). If the ticket can't take it right now (it is stopping), Last check shows it as waiting and it goes in at the next check. Several items of one thread in one check go in the order the script prints them, so print the oldest first. If that ticket was deleted, or put in Done without ever running, the next item makes a new one. Items without `thread` each make their own ticket.
- Checks run only while ckanban runs. After a failed check it waits 2, 4, 8 ... minutes (at most 30); a rate limit is waited out. **Check now** checks at once.
- **Last check found** shows what the last check saw and what became a ticket.
- The script is pinned when you save: if its file changes afterwards, it doesn't run and the automation says *Script changed, review it*. Save it again to run the new version.
- The first check after a save also notes which tools the script called; from then on it may only call those. To allow more, change the script and save it.
- A check runs with a 60 second limit, at most 1 MB of output and 500 items, and only the keys its own connections give it. It runs on this Mac in the board's folder and can run any command you could, so read a script before you save it.
- Your teammates may change, switch off or delete an automation that exists, from a run or chat that is working right now, and say what they changed; the change is also noted on their ticket. On an automation that uses a connection or saved key, its script and its connections stay yours, because the script runs with those rights.
- Only you save new automations and change connections, from the board in your browser: a board run, a check script, the board's terminal or any other program can't, with or without its run header (the board checks that the request comes from a web browser it didn't start, not run headless or remote-controlled, with the board's own page as its origin). This stops runs and scripts from adding automations or using your connections by themselves; it isn't a wall against code running as you, which could also change the board's data folder directly.
- One check makes at most 20 tickets; more new items come with the next checks. A check whose pipe fails (for example a failed `ckanban call | jq`) fails, instead of reading as "nothing found".
- **Copy to board…** makes the same automation on another board, switched off, with a clean memory.
- Deleting an automation or a connection never deletes tickets it made.

## For developers

- `src/schedules/loops.ts`: automations, checks, `ckanban call` grants, tickets.
- `src/schedules/automation-proposal.ts`: the automation card Claude proposes (always Backlog, never starts Claude by itself).
- `src/integrations/`: `passes.ts` (board passes, renewal, calls), `oauth.ts` (generic MCP sign-in), `mcp-client.ts` / `stdio-client.ts` (tool servers), `script.ts` (running a check), `ticket-text.ts` (outside-content block), `ask-claude.ts`, `guard.ts` (who may save), `types.ts`.
- UI: `web/src/features/schedules/AutomationsDialog.tsx`, `AutomationCard.tsx`, `automations.ts`, and the For automations tab in `ConnectionsDialog.tsx`.
- Nothing there knows a service: a new service needs no code.

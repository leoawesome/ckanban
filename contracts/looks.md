# Writing a look for ckanban

A look is another way to draw the board: an office where Claude's foxes sit at one table per feature, a departures
board, a garden. You (or Claude) write it as plain files. Board updates never touch it, and every new board feature
still reaches it, because tapping anything in a look opens the board's own windows (the ticket, its chat, the Inbox,
New ticket).

This guide is all you need to make one. It is the look kit's written contract: the board keeps to it, and the kit only
grows (see "The kit only grows").

## Where a look lives

```
~/.claude-kanban/looks/
  GUIDE.md            this guide (the board puts it here at start-up; don't edit it, it is replaced)
  <id>/               one folder per look; <id> is its name: a-z, 0-9, - and _, at most 48, starting with a-z or 0-9
    look.json         the manifest
    index.html        the whole look, in one file
```

`look.json`:

```json
{ "name": "Pixel office", "description": "One desk per feature, the crew at work", "kit": 1 }
```

- `name`: what the Looks list shows (one line, at most 40 characters). Missing: the folder name.
- `description`: one line under the name (at most 140 characters). Optional.
- `kit`: the kit version the look was written for (a whole number). Required. A look that asks for a newer kit than
  the board has shows "Needs a newer board" instead of loading.

`index.html` holds everything: its HTML, its `<style>` and its `<script>`, all inline. At most 2 MB. Pictures go in
as `data:` URLs (or inline SVG), or use the pictures the board sends (below). The folder and both files must be real
files: a link (symlink) or a hard link to a file elsewhere is refused. Don't use `<link>` elements: the board removes
every one the moment it is added (put styles in a `<style>`).

To try it: open the board, press **Looks** in the top bar, find it under **Yours** and press **Use**. The Looks list
also says what is wrong with a look that can't load.

## Asking Claude for a look

The Looks list has **New look**: describe it in your own words and the board starts a small job ("Make a look: …")
whose run reads this guide and writes the look. Your own looks have **Ask Claude to change it**, built-in ones **Make a
copy to change** (the copy lands under Yours first). While the job runs the look shows under Yours as "Claude is
making it", linked to its job.

How a run puts a look in place (the looks folder is outside the project folder a run works in):
1. It writes the two files into its own outputs folder, in `look/`: `<outputs folder>/look/look.json` and
   `<outputs folder>/look/index.html`, nothing else in that folder.
2. It calls the board tool `install_look` with the look's id (`replace: true` only when asked to change that look).
   Inside a board run the tool takes the look only from that run's own `look/` folder, and only for the run's own
   look ticket: the ticket has the `look` tag, the id is the one on its "Look folder" line, and `replace` works only
   when the ticket changes or updates that look, or when it is the ticket that made the look and the look is still
   exactly what it installed (so a later message on the same ticket can improve it). `ckanban look install` inside a board run follows the same rules.
   Board chats, the Telegram front desk and helpers can't install a look. In your own Claude session or terminal,
   run `ckanban look install <folder> --id <id> [--replace]` (or `install_look` with `from`, the folder's full path).
3. The install checks the look and refuses, writing nothing, when: the id isn't a plain name (above); the folder or a
   file is a link, a hard link or not a regular file; the folder holds anything but `look.json` and `index.html`;
   a file is over its size; the manifest is invalid or asks for a newer kit than the board has; the page isn't UTF-8
   text; a look of that id is already there (without replace); there are already 50 looks. It then puts the look in
   place in one step. A replaced look's old folder is kept in `looks/.old/` (the newest three per look), so a change
   can be undone by moving it back.

Only the user deletes a look: Delete in the Looks list moves its folder to `looks/.old/` the same way, and the toast's
Undo puts it back. A run never deletes a look (there is no tool or command for it); installing a look with the same
id later simply makes it again.

When the board gets a newer kit, the Looks list says what's new (from "What's new for looks" below) and offers "Add it
to <look>", which starts a job to change that look. The look keeps working as it was until then.

## What a look can and can't do

A look runs in a locked-down frame. It can:
- read what the board sends it (the messages below);
- ask the board to open a ticket, a ticket's chat, the Inbox or the New ticket window, right after the user taps in
  the look;
- built-in looks only, for now: move a Backlog ticket (reorder the Backlog, or move it to Planning or Queued), right
  after the user drags in the look. The board ignores `move` from any other look.
- built-in looks only, for now: page through this board's whole Done column, 10 tickets at a time (`page`). The board
  refuses `page` from any other look, so an outside look sees only the snapshot's newest Done tickets.

It can't, and trying fails quietly or with an error in the look's own console:
- reach the network: no `fetch`, XHR, WebSocket, EventSource, `sendBeacon`, WebRTC, images, fonts, scripts or styles
  from any address (only `data:` and `blob:` URLs it makes itself), no forms, no frames, no workers, no new windows,
  and no leaving its page (see below for what Chrome still does when a look tries);
- call the board's API, create, start, stop or delete anything (or move anything, unless it is built in), or read
  keys, cookies or the board's storage;
- use `localStorage`, `sessionStorage`, IndexedDB or cookies (the frame has no origin of its own); keep any state you
  need in memory: the board sends everything again when the look loads;
- make `<link>`, `<iframe>`, `<frame>`, `<object>` or `<embed>` elements, in its page or from script (they become plain
  `x-link`, `x-iframe`... elements; adding one made some other way throws), extend them with
  `customElements.define`, use `document.write`, or parse anything but `text/html` with `DOMParser`.

How sure is the network block? A look can't change anything on the board, but in Chrome it can still send what it
shows to the internet. Only use looks you or your Claude made, or that you have read before putting them in the
looks folder. The known gaps are Chrome's:
- Leaving the page. When a look tries to go to another address (`location.href = …`, a link's `click()`, a meta
  refresh, `navigation.navigate`), Chrome looks up that address and opens a connection to it before the policy
  blocks the navigation. Data spelled into the host name gets out that way, and nothing inside the page can stop it.
  The board then switches the look off ("switched off because it tried to leave its page") and doesn't start it
  again until the user picks it in the Looks list. Don't navigate, ever: a look that does is switched off.
- Preloading. Chrome fetches the address of a `<link rel="prerender">` without asking the policy, so the board keeps
  every `<link>` out of a look's page, with code that runs before the look's own. That part is best effort: a look's
  script runs in the same window, so a new browser feature could open another way round it.

So a look that isn't built in asks first. Before it runs on a device, the plain board shows a note ("<name> isn't
built in…") with Use it and Not now, and the look starts only after Use it. That answer is kept in that browser only,
for that exact page: when the look's `index.html` changes, the note shows again ("<name> changed since you last used
it"). A look that was switched off for trying to leave asks again too. Looks that ship with ckanban never ask.

A look draws only the board area. The top bar, the ticket window, chats, the Inbox and settings stay the board's own.

## Messages

Messages are plain objects sent with `postMessage`. Listen with `window.addEventListener("message", …)`; send with
`parent.postMessage(message, "*")`. Ignore any message whose `type` you don't know, and any field you don't know.

### Look to board

| Message | When |
| --- | --- |
| `{ "type": "ready" }` | Once your look is set up and listening. Send it within 5 seconds of loading, or the board shows the plain board again with a short note. The board answers with `pictures` and `board`. |
| `{ "type": "open", "what": "ticket", "id": "<ticket id>" }` | Open a ticket's window (for example when a desk or card is tapped). |
| `{ "type": "open", "what": "chat", "id": "<ticket id>" }` | Open a ticket's window (kit 1 opens it like `ticket`; a later board may open it on its chat). |
| `{ "type": "open", "what": "inbox" }` | Open the Inbox (what needs the user, on every board). |
| `{ "type": "new" }` | Kit 3: open the board's New ticket window. The user types the ticket there; nothing is made without them. |
| `{ "type": "move", "id": "<ticket id>", "to": "backlog" \| "planning" \| "ready", "before": "<ticket id>" \| null }` | Kit 3, **built-in looks only** for now: move a Backlog ticket as a drag on the board would. `ready` is the Queued column: Claude starts it right away. In `backlog`, it lands above `before` (null: at the end); in `planning` and `ready` it joins the end. Kit 4: the board answers every `move` with `moved`. |
| `{ "type": "page", "what": "done", "page": 2 }` | Kit 5, **built-in looks only** for now: a page of this board's Done column, newest first, `limits.page` (10) tickets a page: page 1 is the newest 10, page 2 the next 10, and so on (a whole number from 1 to 10000). The same cards in the same order as the board's Done column. The board answers every `page` with `paged`. |
| `{ "type": "drag" }` | Kit 4: a drag just started in your look (send it from the press that starts it). Then the drag's one `move` still counts when the user held the mouse down for longer than a tap counts. It goes no further than the board's frame. |

`open` and `new` work only right after the user taps or clicks in your look: send each once, from the tap's handler.
One sent on its own (on a timer, on a new snapshot) is ignored, so a look can never pop a window up by itself. A look
that isn't built in gets one per tap: after one, the next needs a new tap once the first has stopped counting (the
browser decides how long a tap counts, up to about 5 seconds), or once the user closed the window it opened; a second
tap inside that time is ignored, even if focus moved back into your look. Only ids the board holds open (the ids it
sent you); anything else is ignored, and so is more than one request a second.

`move` is taken only from looks that ship with ckanban, right after a tap or drag in the look, for a ticket whose card
sits in Backlog, to Backlog, Planning or Queued, with a `before` that sits in Backlog. The board then does exactly
what a drag on the board does, with its Undo and any confirm it shows; anything else is refused. Kit 4: say what
happened only once the board's `moved` answer comes (not when the note is dropped), and put the note back when it
says no. A mouse gives the tap mark when it is pressed, and the browser stops counting it about 5 seconds later
(letting go gives none): send `drag` from the press, so a longer drag still gets its one move.

`page` is taken only from looks that ship with ckanban; any other look gets `paged` with `ok: false` and no items. It
needs no tap. Ask for one page at a time: a `page` sent while the last one hasn't been answered gets `ok: false`
("Still getting the last page"); ask again once the answer comes. Each page is one request to the board's server,
never the whole column. The ids in a `paged` answer open like the snapshot's (`open` with what "ticket" or "chat",
after a tap), even for a ticket the board hasn't loaded: the board keeps the ids of the last 50 it paged to the look
(about the 5 newest pages asked), and an older one is ignored until its page is asked again.

### Board to look

Every message has `type` and `kit` (the board's kit version).

**`board`**: what the board shows now. Sent after `ready` and again whenever something changes (at most a few times a
second). Each one is complete: draw from the newest and forget the last.

```js
{
  type: "board", kit: 2, sentAt: "2026-12-14T10:00:00.000Z",
  board: { name: "kanban" },
  theme: {
    mode: "light" | "dark",
    colors: { bg, surface, "surface-2", border, "border-strong", text, muted, accent, "accent-strong", "accent-text",
              "on-accent", "accent-soft", ok, "ok-soft", warn, "warn-soft", err, "err-soft", info, "info-soft",
              "st-running", "st-review", "st-planning", "st-done",
              "agent-build", "agent-fix", "agent-test", "agent-explore", "agent-review" },   // CSS colour strings
    font: "-apple-system, …"
  },
  columns: [ { id: "backlog" | "planning" | "in_progress" | "review" | "done", name: "Backlog", count: 4 }, … ],
  running: 3,                      // tickets running now
  features: [                      // features in progress, busiest first
    {
      id, title,
      column: "in_progress",       // the column its card shows in
      step: "Build the look kit" | null,   // the plan step it is on now
      note: "Built the kit; next: the switch" | null,   // Claude's short note on its card
      plan: [ { text, state: "todo" | "doing" | "done" | "dropped" } ], planMore: 0,
      working: true, needsYou: false,
      tasksDone: 2, tasksTotal: 5,
      tasks: [                     // open tasks first (running ones first), then the most recently finished
        {
          id, title,
          role: "build" | "fix" | "test" | "explore" | "review" | "task",
          roleName: "Builder" | "Fixer" | "Tester" | "Explorer" | "Reviewer" | "Task",
          ai: "claude",            // or "codex", "gemini", "grok"
          account: "A" | null,     // which Claude account, when there are several
          state: "working" | "waiting" | "done" | "passed" | "problem" | "failed" | "needs_you" | "in_review" | "paused",
          mood: "idle" | "thinking" | "working" | "waiting" | "done" | "failed",   // the face to show
          doing: "Running bun test" | null,     // what it does right now, while it runs
          needsYou: false,
          startedAt: "…" | null    // when its current run started
        }
      ],
      tasksMore: 0,
      account: "A" | null,         // kit 2: the lead's own Claude account, face and line, like a task's
      mood: "working",
      doing: "Drawing mockups" | null
    }
  ],
  featuresMore: 0,
  needsYou: { count: 2, items: [ { id, title, why: "Questions for you" } ] },
  review:   { count: 3, items: [ { id, title } ] },
  backlog:  { count: 12, items: [ { id, title } ] },          // kit 2: in board order
  done:     { count: 1406, recent: [ { id, title, feature: true } ] },   // newest first, at most limits.recent (kit 5: 10)
  solo: {                          // kit 4: single tickets (not features, not tasks) in Planning, Queued and In progress
    count: 3,                      // all of them
    counts: { planning: 1, queued: 0, in_progress: 2 },   // all of them, per column
    items: [                       // In progress, then Queued, then Planning; each column in board order (pinned first),
                                   // at most limits.solo per column
      {
        id, title,
        place: "planning" | "queued" | "in_progress",   // where its card is (queued: waiting to start)
        state: "working" | "waiting" | "needs_you",   // needs_you: it waits on the user's answer
        mood: "idle" | "thinking" | "working" | "waiting" | "done" | "failed",   // the face to show
        doing: "Running bun test" | null,   // what it does right now, while it runs
        needsYou: false,
        account: "A" | null      // which Claude account, when there are several
      }
    ]
  },
  limits: { features: 12, tasks: 12, plan: 20, items: 10, solo: 12, recent: 10, page: 10, events: 20, text: 200 }
}
```

Lists are capped (`limits`): real boards have thousands of tickets. `…More` and `count` say how many were left out.
Texts are cut at `limits.text` characters. Use `theme.colors` so the look matches the board in light and dark; a new
`board` message arrives when the user switches.

**`pictures`**: Claude's animal (the fox, unless the user picked another) in every mood, and each role's colour. Sent
after `ready`, and again as the 3D loops finish (each one is complete).

```js
{
  type: "pictures", kit: 2,
  claude: { name: "Claude", animal: "fox", tile: "cream", tileColors: { a: "#fbf1e3", b: "#f1dcc0" } },
  moods: {
    idle: {
      flat: "data:image/svg+xml,…",          // always there: the flat animal, 40x40, no background
      strip: { src: "data:image/png;base64,…", frames: 32, ms: 4000, loop: true, still: 0 } | null
    },
    thinking: {…}, working: {…}, waiting: {…}, done: {…}, failed: {…}
  },
  roles: { build: { name: "Builder", color: "#6f4fb0", icon: "<svg …>" }, fix: {…}, test: {…}, explore: {…}, review: {…}, task: {…} }
}
```

A `strip` is the 3D animal as `frames` pictures side by side in one image, played in `ms` milliseconds: show it in a
square box with `overflow: hidden`, make the image `frames * 100%` wide and move it with
`animation: play <ms>ms steps(<frames>) <loop ? "infinite" : "1">` from `translateX(0)` to `translateX(-100%)`. Use the
`still` frame (`translateX(-still / frames * 100%)`) when the user prefers reduced motion. While `strip` is null, show
`flat`. Draw the role by tinting the tile or a badge with the role's colour, not by drawing another animal. A role's
`icon` (kit 2) is the board's own icon for it (Builder hammer, Fixer wrench, Tester flask, Explorer compass, Reviewer
magnifier, a tick for other tasks) as a whole `<svg>`, stroked in `currentColor`: put it inline and set `color`.

**`event`**: one moment, for a little animation. Sent as it happens, never for old news.

```js
{ type: "event", kit: 2, event: "shipped" | "landed" | "question" | "run-started" | "run-ended", id, title, at }
```

- `shipped`: a ticket reached Done. `landed`: a whole feature did (its card also gets a `shipped` first, so play one or the other).
- `question`: a ticket started needing the user.
- `run-started`, `run-ended`: a ticket's run started or ended.

The next `board` message carries the new state; an event only says something happened.

**`moved`** (kit 4): the board's answer to each `move` your look asked for.

```js
{ type: "moved", kit: 4, id: "<the id you sent>" | null, to: "backlog" | "planning" | "ready" | null, ok: true, why: null }
{ type: "moved", kit: 4, id, to, ok: false, why: "The board can't move it there now." }   // a short line to show
```

`ok: true`: the board moved it, and the next `board` message shows it there. `ok: false`: nothing moved; show `why`
and put the note back where it was.

**`paged`** (kit 5): the board's answer to each `page` your look asked for.

```js
{ type: "paged", kit: 5, what: "done", page: 2, ok: true, why: null,
  items: [ { id, title, feature: true } ],   // that page of Done, newest first, at most limits.page
  total: 1406,                               // every card in Done
  more: true }                               // older pages follow
{ type: "paged", kit: 5, what: "done", page: 2 | null, ok: false, why: "Still getting the last page. Ask again when it comes.",
  items: [], total: 0, more: false }          // a short line to show; page null when it wasn't a whole number from 1
```

A page past the end comes back `ok: true` with no items. Done changes while the user pages (a ticket ships, one is
deleted), so a ticket can show on two pages or none: ask for page 1 again when the user goes back to the top.

## Rules for a good look

- Works at phone width (about 390px, touch, taps of at least 44px) and on a computer (1280px and up).
- Light and dark: colours from `theme.colors`.
- Respects reduced motion: `@media (prefers-reduced-motion: reduce)` and still frames.
- Everything tappable is a real `<button>` with a label, so it works with a keyboard and a screen reader.
- Shows something useful before the first `board` arrives (a short "Loading…"), and an empty board kindly.
- Never shows more than it was sent, and never guesses at ids.

## A tiny look

`~/.claude-kanban/looks/counts/look.json`:

```json
{ "name": "Counts", "description": "Big numbers, one per column", "kit": 1 }
```

`~/.claude-kanban/looks/counts/index.html`:

```html
<!doctype html>
<html lang="en">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { margin: 0; padding: 16px; font: 16px/1.4 system-ui, sans-serif; }
  .cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
  .col { border-radius: 12px; padding: 16px; }
  .col b { display: block; font-size: 40px; }
  button { min-height: 44px; padding: 0 16px; border-radius: 8px; border: 1px solid; font: inherit; cursor: pointer; }
</style>
<p id="hi">Loading…</p>
<div class="cols" id="cols"></div>
<p><button id="inbox" hidden></button></p>
<script>
  const $ = (id) => document.getElementById(id);
  addEventListener("message", (e) => {
    const m = e.data;
    if (!m || m.type !== "board") return;            // ignore what we don't use
    const c = m.theme.colors;
    document.body.style.background = c.bg;
    document.body.style.color = c.text;
    $("hi").textContent = m.board.name;
    $("cols").replaceChildren(...m.columns.map((col) => {
      const d = document.createElement("div");
      d.className = "col";
      d.style.background = c.surface;
      d.innerHTML = "<b></b><span></span>";
      d.querySelector("b").textContent = col.count;
      d.querySelector("span").textContent = col.name;
      return d;
    }));
    const n = m.needsYou.count;
    $("inbox").hidden = n === 0;
    $("inbox").textContent = n + (n === 1 ? " thing needs you" : " things need you");
  });
  $("inbox").onclick = () => parent.postMessage({ type: "open", what: "inbox" }, "*");
  parent.postMessage({ type: "ready" }, "*");
</script>
</html>
```

## The kit only grows

- A field, message or request is added in a new kit version; none is ever removed, renamed or given another meaning.
- A look written for kit 1 keeps working on every later board. Ignore fields you don't know.
- Set `kit` in `look.json` to the version whose fields you use.

## What's new for looks

- **Kit 1** (December 2026): the first kit. Messages `board`, `pictures` and `event` (shipped, landed, question,
  run-started, run-ended); requests `ready` and `open` (ticket, chat, inbox; only right after a tap in the look).
  `<link>` elements are removed.
- **Kit 2** (December 2026): `backlog` (count and the first items, in board order); each feature's own `account`,
  `mood` and `doing`, like a task's; each role's `icon` in `pictures`.
- **Kit 3** (December 2026): request `new` (opens the board's New ticket window after a tap); request `move` (reorder
  the Backlog, or move a Backlog ticket to Planning or Queued), which works only for built-in looks for now. A look
  that isn't built in may open again as soon as the window it opened is closed.
- **Kit 4** (December 2026): `solo` in `board`: the single tickets (not features or their tasks) in Planning, Queued
  and In progress, each with its title and id, `place` (planning, queued, in_progress), `state` (working, waiting,
  needs_you), face, what it does now and its Claude account; in board order within each column, with `counts` per
  column. For example, a Planning whiteboard: draw each item whose `place` is "planning" by its title, mark the
  needs_you ones as waiting on the user's answer, open the ticket with `open` on a tap, and say "+N more" when
  `counts.planning` is more than you drew. The board answers each `move` with `moved` (ok, or why not), and a look
  sends `drag` when a drag starts so a long mouse drag still counts.
- **Kit 5** (December 2026): `done.recent` holds the newest 10 (was 5). Request `page` (built-in looks only for now):
  a page of this board's whole Done column, 10 at a time, answered with `paged` (the items, `total`, and `more` when
  older pages follow); its ids open with `open`. For example, a Shipped shelf with Older and Newer: ask for page 2 on
  Older, draw the answer's items as books, and open one with `open` on a tap.

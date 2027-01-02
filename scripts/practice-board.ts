/**
 * A safe trial board with sample tickets, to look at a screen or try a change:
 *
 *   bun run practice-board <scene>       (start it in the background; it runs until its process is stopped)
 *
 * It gets its own server (scripts/test-server.ts): a ready one while rust/ is unchanged, else it builds what changed.
 * It prints one line `Practice board: http://127.0.0.1:<port>/`. Every start gets its own port, data folder and project
 * folder, all inside one new folder in /tmp, and takes no path, so it can't be pointed at a real project or at
 * ~/.claude-kanban. On a Mac the server also runs in a sandbox that refuses to write anywhere else or to reach
 * other machines. The AIs, Chrome, notifications and so on are the tests' stand-ins
 * (test/contract/daemon.ts). The folder goes when the board stops, also after a kill -9 (see `guard`).
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Daemon } from "../test/contract/daemon";
import type { Step } from "../test/contract/runs";
import { type SampleTicket, sampleChats } from "./practice-chat";
import { DREAM_BOARDS, sampleDays } from "./practice-dreaming";
import { sampleChat, sampleUse, sessionId, usageAnswer } from "./practice-usage";
import { chatLine, encodeProjectDir, ticketText } from "./speedcheck/sample-files";
import { chooseServer } from "./test-server";

const SRC = resolve(import.meta.dir, "..");
const SLUG = "bakery";
/** The sample board's own teammate (defaultId in test/contract/huddle-bots.ts). */
const PIP = "a".repeat(32);

const SCENES: Record<string, { about: string; tickets: (b: Board) => void; after?: (d: Daemon) => Promise<void> }> = {
  mixed: { about: "tickets in every column: planned, at work, asking, stuck, tracked and done", tickets: mixed, after: planning },
  feature: { about: "a running feature: two tasks done, two at work, two still to come", tickets: feature },
  chat: { about: "the Chat page: a main teammate that handed out tickets on three boards, with their news, and one on Pip's own hidden board; a ticket Mira works on asks in her chat; tell Pip to ask Mira something", tickets: chatPage, after: mira },
  cards: { about: "the Chat page with every card a teammate can show, a form to answer, and a ticket with the same form", tickets: cardTickets, after: cards },
  new: { about: "a new install: no board and no teammate yet, the Chat page is there", tickets: () => {} },
  usage: { about: "Plan usage: what used the 5-hour limit now and in earlier sessions, on three boards", tickets: usage },
  ais: { about: "Your AIs (Team, Defaults): Codex has two teammates, a ticket at work, one that waits and a weekly job, on two boards", tickets: (b) => moreBoards(b.home), after: ais },
  huddle: { about: "an open meeting (huddle) on a ticket, with three teammates, messages and a finding", tickets: huddleHost, after: huddle },
};

const name = process.argv[2] ?? "";
const scene = Object.hasOwn(SCENES, name) && process.argv.length === 3 ? SCENES[name] : null;
if (!scene) {
  if (name && !Object.hasOwn(SCENES, name)) console.error(`There is no scene "${name}".`);
  console.error(`Usage: bun run practice-board <scene>\n\nScenes:\n${Object.entries(SCENES).map(([k, s]) => `  ${k.padEnd(8)} ${s.about}`).join("\n")}`);
  process.exit(2);
}

// Looked at before the server, which may take a build. Its test asks for the board only, where the page may not be built.
if (!existsSync(join(SRC, "web/dist/index.html")) && process.env.PRACTICE_BOARD_NO_PAGE !== "1") {
  console.error("There is no web page in this copy yet. Run: bun run build:web");
  process.exit(1);
}

// Read before a build, which can take minutes: `bun run` may be stopped during it (see below).
const parent = process.ppid;
// The server, picked like `bun run test` does: a ready one while rust/ is unchanged, else a build of what changed. A
// test run has picked one already (CKANBAN_CONTRACT_DAEMON). Done before the temp folder and the sandbox exist.
const picked = process.env.CKANBAN_CONTRACT_DAEMON ? null : chooseServer(SRC, false);
if (picked) console.error(picked.line);
if (picked && picked.exitCode !== 0) {
  console.error("The practice board didn't start: its server couldn't be built. What went wrong is above; if nothing is, Rust's cargo is missing here.");
  process.exit(1);
}

const ROOT = mkdtempSync(join(realpathSync(existsSync("/tmp") ? "/tmp" : "/var/tmp"), "ckanban-practice-"));
/** Sample runs "work" until this file exists. */
const STOP = join(ROOT, "stop");
// Everything startDaemon (and the server) puts in the temp folder lands in ROOT.
process.env.TMPDIR = ROOT;

// Cleans up when this process can't (kill -9): waits for it to be gone, ends the sample runs and the server, removes ROOT.
const guard = Bun.spawn(["/bin/sh", "-c", `
while kill -0 "$1" 2>/dev/null; do sleep 1; done
[ -d "$2" ] || exit 0
touch "$2/stop"
# No pid yet: killed while the server started, which then ends by itself within 5 seconds (CKANBAN_PARENT_PID).
pid=$(cat "$2/server.pid" 2>/dev/null) && kill "$pid" 2>/dev/null || sleep 7
n=0; while [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; do n=$((n+1)); [ $n -gt 10 ] && kill -9 "$pid"; sleep 1; done
rm -rf "$2"`, "guard", String(process.pid), ROOT], { stdio: ["ignore", "ignore", "ignore"], detached: true });
guard.unref();

let board: Daemon | null = null;
let starting: Promise<Daemon> | null = null;
let stopping = false;
async function stop(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  writeFileSync(STOP, "");
  // Stopped while the server starts: it is only known, and stoppable, once it answers.
  board ??= await (starting as Promise<Daemon> | null)?.catch(() => null) ?? null;
  await board?.stop();
  rmSync(ROOT, { recursive: true, force: true });
  process.exit(code);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void stop(0));
// `bun run` was stopped without passing it on.
if (process.env.npm_lifecycle_event === "practice-board") setInterval(() => process.ppid !== parent && void stop(0), 1000);

/** The server's command: on a Mac in a sandbox that can't write outside ROOT or reach other machines. */
function command(server: string[]): string[] {
  const rules = `(version 1)(allow default)
(deny file-write*)(allow file-write* (subpath (param "ROOT")) (subpath "/dev"))
(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))`;
  const box = ["/usr/bin/sandbox-exec", "-D", `ROOT=${ROOT}`, "-p", rules];
  // A sandbox can't start inside another one; that other one already limits what this may change.
  if (existsSync(box[0]) && Bun.spawnSync([...box, "/usr/bin/true"]).exitCode === 0) return [...box, ...server];
  console.log("Note: no sandbox here, so don't add a real project folder to this board.");
  return server;
}

async function send(d: Daemon, method: string, path: string, body: unknown, headers?: Record<string, string>): Promise<any> {
  const r = await d.api(method, path, body, headers);
  if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${r.text}`);
  return r.data;
}

/** Writes the sample tickets into the data folder before the server starts. */
class Board {
  private order = 0;
  private chats = 0;
  constructor(readonly home: string, readonly claudeDir: string, readonly project: string) {}

  ticket(key: string, title: string, status: string, o: { board?: string; body?: string; hoursAgo?: number; work?: Step; chat?: [string, string]; form?: object[]; proposal?: { id: string; title: string; description: string }; outputs?: Record<string, string>; fields?: Record<string, unknown> } = {}): void {
    const at = new Date(Date.now() - (o.hoursAgo ?? 30) * 3_600_000).toISOString();
    const fields: Record<string, unknown> = { mode: "auto", ...(status === "done" ? { doneAt: at, outcome: "done", runCount: 1, lastRunAt: at } : {}), ...o.fields };
    if (typeof fields.lastActivity === "string") fields.lastActivity = JSON.stringify(fields.lastActivity);
    if (o.chat) Object.assign(fields, { sessionId: this.chat(o.chat, at, o.form, o.proposal), sessionStarted: true, ...(o.form ? { runEndedAt: at } : {}), worktree: JSON.stringify(this.project), runCount: 1, lastRunAt: at });
    if (o.work) {
      // The stand-in's script for this ticket's run, tied to it by name (FAKE_SCRIPT_DIR in test/fixtures/fake-claude.ts).
      writeFileSync(join(ROOT, "scripts", `${key}.json`), JSON.stringify([{ waitFile: STOP, ...o.work }]));
      writeFileSync(join(ROOT, "scripts", `${SLUG}--${id(key)}.name`), key);
    }
    const dir = join(this.home, "profiles", o.board ?? SLUG, "tickets", id(key));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ticket.md"), ticketText(id(key), title, status, this.order++, at, fields) + (o.body ?? ""));
    for (const [name, text] of Object.entries(o.outputs ?? {})) {
      mkdirSync(dirname(join(dir, "outputs", name)), { recursive: true });
      writeFileSync(join(dir, "outputs", name), text);
    }
  }

  /** form: the reply also asks these questions with a form. */
  private chat([asked, answered]: [string, string], at: string, form?: object[], proposal?: { id: string; title: string; description: string }): string {
    const sid = `00000000-0000-4000-8000-${String(++this.chats).padStart(12, "0")}`;
    const dir = join(this.claudeDir, "projects", encodeProjectDir(this.project));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sid}.jsonl`), [
      chatLine(sid, `${sid}-1`, at, "user", asked, this.project),
      chatLine(sid, `${sid}-2`, at, "assistant", [
        { type: "text", text: answered },
        ...(proposal ? [{ type: "tool_use", id: proposal.id, name: "mcp__ckanban__propose_ticket", input: { title: proposal.title, description: proposal.description } }] : []),
        ...(form ? [{ type: "tool_use", id: `tu_${sid}`, name: "mcp__ckanban__ask_questions", input: { questions: form } }] : []),
      ]),
    ].join("\n") + "\n");
    return sid;
  }
}

/** A sample ticket's id: the board's format, with a 4-letter key. */
function id(key: string): string {
  return `t_20260901_${key}`;
}

function tryIt(text: string) {
  return { at: new Date().toISOString(), text };
}

/** A run at work: its checklist, with `at` as the step it is on, and the files it looks at. */
function working(steps: string[], at: number, files: string[]): Step {
  const items = steps.map((text, i) => ({ text, state: i < at ? "done" : i === at ? "doing" : "todo" }));
  return {
    calls: [{ method: "POST", path: `/api/profiles/${SLUG}/tickets/{ticket}/run-plan`, body: { items } }],
    tools: files.map((f) => ({ name: "Read", input: { file_path: f } })),
  };
}

function mixed(b: Board): void {
  b.ticket("hols", "Holiday opening hours on every page", "backlog", { body: "We close early on 24 and 31 December.", hoursAgo: 50 });
  b.ticket("menu", "Print version of the cake menu", "backlog", { hoursAgo: 72, fields: { tags: ["menu"] } });
  b.ticket("lang", "Spanish translation of the order page", "backlog", { hoursAgo: 120 });
  b.ticket("gift", "Gift cards: how should they work?", "planning", {
    hoursAgo: 3, chat: ["We want to sell gift cards. Plan it with me.", "Gift cards could be a fixed amount or any amount. Fixed amounts are quicker to build and easier to explain at the counter.\n\nShould a card work **online only**, or in the shop too?"],
    fields: { mode: "interview", interviewed: true },
    work: { tools: [{ name: "Read", input: { file_path: "src/order/form.ts" } }] },
  });
  b.ticket("pick", "Let customers pick a pickup time", "ready", {
    body: "Customers choose a 15 minute slot between 8:00 and 17:00.", hoursAgo: 1,
    work: working(["Read the order form", "Add the time slots", "Check it on a phone"], 1, ["src/order/form.ts", "src/order/slots.ts"]),
  });
  b.ticket("phot", "Smaller photos so the home page opens faster", "ready", { hoursAgo: 1, work: working(["Find the large photos", "Save smaller copies"], 0, ["src/home/photos.ts"]) });
  b.ticket("bags", "New cake boxes from the printer", "review", {
    hoursAgo: 26, chat: ["Ask the printer for a price for 500 boxes.", "I wrote to the printer. They answer within two days."],
    fields: { outcome: "done", lastActivity: "Waits for the printer's price.", tracking: { on: true, since: new Date(Date.now() - 26 * 3_600_000).toISOString() } },
  });
  b.ticket("logo", "Which logo goes on the new bags?", "review", {
    hoursAgo: 2, chat: ["Put our logo on the new bag design.", "I found two logos: the round one from the website and the older one with the wheat.\n\n**Which one should go on the bags?**\n\nThe round one is easier to print small."],
    fields: { outcome: "needs_input", lastActivity: "Which logo should go on the bags: the round one or the one with the wheat?" },
  });
  b.ticket("wind", "Cakes for the shop window in January", "review", {
    hoursAgo: 1, chat: ["Plan the shop window for January.", "I can plan the window once I know three things."],
    form: [
      { question: "Which cake stands in the middle?", options: [{ label: "Lemon tart", description: "Sold best last January", recommended: true }, { label: "Carrot cake" }, { label: "Chocolate cake" }] },
      { question: "Which signs should we print?", multiSelect: true, options: [{ label: "Prices" }, { label: "Allergy icons" }, { label: "Opening hours" }] },
      { question: "When does the window change?", options: [{ label: "2 January", recommended: true }, { label: "6 January" }] },
    ],
    fields: { outcome: "needs_input", lastActivity: "Three questions about the shop window." },
  });
  b.ticket("cart", "Cart keeps its cakes after a reload", "review", {
    hoursAgo: 5, chat: ["The cart is empty after a reload. Fix it.", "The cart now stays as it was after a reload, for 7 days.\n\nI changed `src/cart/store.ts` and added a test that reloads the page."],
    fields: { outcome: "done", lastActivity: "The cart keeps its cakes for 7 days, also after a reload.", tryIt: tryIt("Put a cake in the cart and reload the page: it is still there.") },
  });
  b.ticket("pays", "Card payments fail for some customers", "review", {
    hoursAgo: 8, chat: ["Find out why some card payments fail.", "I can't open the payment provider's log without a login, so I can't see why these payments fail."],
    fields: { outcome: "blocked", lastActivity: "Needs a login for the payment provider to read its log." },
  });
  for (const [i, t] of ["Contact form sends a copy to the customer", "Allergy icons on every cake", "Fix the broken link to the wedding page", "Bigger text on the opening hours sign", "Old prices removed from the footer"].entries()) {
    b.ticket(`don${i}`, t, "done", { hoursAgo: 6 + i * 20, fields: { lastActivity: "Done and checked on phone and desktop." } });
  }
}

/** The boards beside the bakery, each with a folder of its own. */
function moreBoards(home: string): void {
  DREAM_BOARDS.forEach(({ slug, name }, i) => {
    const path = join(ROOT, "folders", slug);
    mkdirSync(path, { recursive: true });
    mkdirSync(join(home, "profiles", slug), { recursive: true });
    writeFileSync(join(home, "profiles", slug, "profile.json"), JSON.stringify({ name, slug, path, baseBranch: "main", model: null, createdAt: `2026-09-0${i + 2}T08:00:00.000Z` }, null, 2) + "\n");
  });
}

/** Dreaming's sample days, with the boards and tickets they name. */
function dreams(b: Board, home: string): void {
  moreBoards(home);
  b.ticket("wrap", "Gift wrap as an extra", "done", { board: "flowers", hoursAgo: 30 });
  const card = (key: string, title: string, board: string, place: string, now: string, next: string) =>
    b.ticket(key, `Dreaming: ${title}`, "backlog", {
      board, hoursAgo: 4, fields: { mode: "auto", tags: ["dreaming"] },
      body: `The board's nightly run suggests this; nothing was changed yet. Starting this ticket is the user's yes: make exactly what is below, word for word, and nothing else.\n\n### ${title}\n\n**Where:** ${place}\n\n**Now:**\n\`\`\`\n${now}\n\`\`\`\n\n**New wording:**\n\`\`\`\n${next}\n\`\`\``,
    });
  card("dfil", "AGENTS.md should say to open the shop before the order test", SLUG, "The file `AGENTS.md` in this project.", "Run the order test after each change.", "Run the order test after each change. It only passes with a pickup day in the future, so set one first.");
  card("dpip", "Pip should check the keyboard on a phone too", SLUG, "The instructions of the teammate @pip, the ones for this board.", "Order a cake on a phone from start to end.", "Order a cake on a phone from start to end, also with the keyboard open.");
  card("agnt", "AGENTS.md should say how to start the shop on a Mac", "flowers", "The file `AGENTS.md` in this project.", "Start the shop first.", "Start the shop first with `make shop`.");
  sampleDays(home, SLUG, id);
}

/** The planning chat goes on, so its ticket sits in Planning (one that waits for an answer is in Need me). */
async function planning(d: Daemon): Promise<void> {
  await send(d, "POST", `/api/profiles/${SLUG}/tickets/${id("gift")}/chat`, { text: "In the shop too, please." });
}

function feature(b: Board): void {
  const task = (key: string, title: string, status: string, o: Parameters<Board["ticket"]>[3] = {}) =>
    b.ticket(key, title, status, { ...o, fields: { earlierSessions: [{ sessionId: sessionId(key) }], teammate: PIP, tool: true, partOf: id("shop"), parentId: id("shop"), planKey: key, startedBy: "ai", ...o.fields } });
  b.ticket("shop", "Online shop: order a cake and pick it up", "review", {
    body: "Customers order a cake online, pay by card and pick it up in the shop.", hoursAgo: 4,
    chat: ["Build an online shop for our cakes.", "I split this into six tasks. The cake list and the cart are done; the pickup times and the card payment are being built now."],
    // Its own short check-in when the plan starts.
    work: { waitFile: undefined, text: "The pickup times and the card payment are at work. The order email comes next.", summary: "Two tasks done, two at work, two to come.", tryIt: "Open the shop page and put a cake in the cart." },
    fields: { main: true, earlierSessions: [{ sessionId: sessionId("main") }], outcome: "done", lastActivity: "Two tasks done, two at work, two to come.", plan: { state: "running" } },
  });
  task("list", "List the cakes with photos and prices", "done", { hoursAgo: 3, fields: { kind: "build", lastActivity: "The page shows all 24 cakes." } });
  task("cart", "Cart that keeps its cakes", "done", { hoursAgo: 2, fields: { kind: "build", lastActivity: "The cart stays as it was after a reload." } });
  task("slot", "Pick a pickup time", "ready", { hoursAgo: 1, fields: { kind: "build" }, work: working(["Read the order form", "Add the time slots", "Check it on a phone"], 1, ["src/order/form.ts", "src/order/slots.ts"]) });
  task("card", "Pay by card", "ready", { hoursAgo: 1, fields: { kind: "build" }, work: working(["Add the payment page", "Show a failed payment", "Test with a trial card"], 2, ["src/pay/page.ts"]) });
  task("send", "Email with the order and the pickup time", "backlog", { hoursAgo: 1, fields: { kind: "build", dependsOn: ["slot", "card"] } });
  task("walk", "Order a cake on a phone from start to end", "backlog", { hoursAgo: 1, fields: { kind: "test", dependsOn: ["send"] } });
  b.ticket("hols", "Holiday opening hours on every page", "backlog", { hoursAgo: 50 });
}

/** The stand-in for Anthropic's usage answer (scene `usage`). */
let planResets = "";
const planUse = name === "usage" ? usageAnswer(() => ({ percent: 46, resetsAt: planResets })) : null;

/** Many tickets and chats that used Claude's 5-hour limit, in the session going on now and in earlier ones. */
function usage(b: Board): void {
  moreBoards(b.home);
  feature(b);
  const one = (key: string, title: string, board: string, o: Parameters<Board["ticket"]>[3] = {}) =>
    b.ticket(key, title, "done", { board, hoursAgo: 2, ...o, fields: { sessionId: sessionId(key), sessionStarted: true, ...o.fields } });
  one("rose", "Valentine page with the rose boxes, their prices and a picture of each box", "flowers");
  one("bred", "Sourdough recipe in both sizes", "recipes");
  one("sign", "Bigger text on the opening hours sign", SLUG);
  one("wrap", "Gift wrap as an extra", "flowers");
  one("tags", "Price tags with the new logo", SLUG);
  one("icon", "Allergy icons on every cake", SLUG);
  one("foot", "Old prices removed from the footer", SLUG);
  sampleChat(b.home, SLUG, "ovenchat", "Which oven setting for the lemon tart?", sessionId("oven"));
  sampleChat(b.home, "flowers", "vasechat", "Names for the new vases", sessionId("vase"));
  const s = sessionId;
  const windows = [
    { ended: 160, percent: 71, used: { [s("rose")]: 22, [s("sign")]: 9, [s("gone")]: 4 } },
    { ended: 27, percent: 94, used: { [s("bred")]: 21, [s("list")]: 16, [s("cart")]: 8, [s("vase")]: 2, [s("term")]: 5 } },
    { ended: 3, percent: 62, used: { [s("list")]: 9, [s("cart")]: 11, [s("main")]: 3, [s("rose")]: 12, [s("oven")]: 1.2, [s("term")]: 2 } },
    { ended: -2, percent: 46, used: {
      [s("main")]: 3, [s("slot")]: 9, [s("card")]: 7, [s("cart")]: 1, [s("rose")]: 8, [s("oven")]: 5, [s("bred")]: 4, [s("sign")]: 2.6, [s("vase")]: 1.2, [s("wrap")]: 0.7, [s("tags")]: 0.5, [s("icon")]: 0.02, [s("foot")]: 0.3, [s("term")]: 3 } },
  ];
  planResets = sampleUse(b.home, b.claudeDir, windows);
  planUse?.signIn(b.claudeDir);
}

/** A made-up design for a question's Preview: a page with a coloured cover, longer than the window. */
const cover = (from: string, to: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>
body{margin:0;padding:32px 20px;background:#fff8ef;color:#4b2a1e;font:16px/1.5 system-ui}main{max-width:900px;margin:auto}h1{font:700 34px Georgia,serif;margin:0}
.c{height:240px;margin:20px 0;border-radius:14px;background:linear-gradient(120deg,${from},${to})}.b{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px}.b p{margin:0;padding:16px;border-radius:12px;background:#fff}
</style><main><h1>For your Valentine</h1><p>Fresh roses in a box, ready on 14 February.</p><div class="c"></div><div class="b"><p><b>Small box</b><br>9 roses</p><p><b>Medium box</b><br>16 roses</p><p><b>Large box</b><br>25 roses</p></div></main>`;

/** Files a message names, in the project and beside it, for the menu of a link and the file beside the chat. Returns the message. */
function sampleFiles(project: string): string {
  const put = (path: string, text: string | Uint8Array) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; };
  put(join(project, "docs/menu-notes.md"), "# Menu page\n\nThe page shows every cake with its price.\n\n## What is on it\n\n- 14 cakes, in the order of the shop window\n- A picture for each one\n- Opening hours at the bottom\n\n## Still open\n\n- The price of the lemon tart\n");
  const rules = put(join(dirname(project), "shop/house-rules.md"), "# House rules\n\n- Lead with the answer.\n- Prices always with two digits after the dot.\n");
  const film = put(join(dirname(project), "shop/oven-film.bin"), new Uint8Array(4000));
  const tidy = put(join(dirname(project), "shop/tidy.command"), "#!/bin/sh\necho tidy\n");
  return `It is all written down:\n\n- The notes are in \`docs/menu-notes.md\`, the rules in \`${rules}\`\n- The pictures wait in \`${dirname(rules)}\`, the film of the oven is \`${film}\`, and \`${tidy}\` cleans up\n- Try the page at http://localhost:4173/menu, or read [how other bakeries do it](https://example.com/bakery-menus)`;
}

/** Pip's own board (contracts/api.md, "A teammate's own board"): for what fits no board. */
const OWN = `teammate-${PIP}`;

/** What Pip wrote and hasn't sent: the background of its saved question. */
const TARTS = "Hi Nora,\n\nyes, we can bake 40 lemon tarts for Saturday. You can pick them up from 9:00.\nThe price is 120 euro.\n\nPip, Corner bakery";

/** The Chat page: tickets in every state on three boards, and two chats that handed them out. */
function chatPage(b: Board): void {
  moreBoards(b.home);
  const links = sampleFiles(b.project);
  const files = join(b.home, "attachments");
  mkdirSync(files, { recursive: true });
  const prices = "a".repeat(32) + ".txt", order = "b".repeat(32) + ".txt";
  writeFileSync(join(files, prices), "Lemon tart 3.00\nRose cake 5.00\n");
  writeFileSync(join(files, order), "Spring market, Saturday\n40 lemon tarts and 12 rose cakes\n");
  const folder = join(b.home, "teammate-boards", OWN);
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(b.home, "profiles", OWN), { recursive: true });
  writeFileSync(join(b.home, "profiles", OWN, "profile.json"), JSON.stringify({ name: "Pip's board", slug: OWN, path: folder, baseBranch: "", model: null, ofTeammate: PIP, workspace: "folder", createdAt: "2026-09-05T08:00:00.000Z" }, null, 2) + "\n");
  const on = (key: string, board: string, title: string): SampleTicket => ({ key, board, title });
  const t = {
    cart: on("cart", SLUG, "Cart keeps its cakes after a reload"),
    hour: on("hour", SLUG, "Opening hours for the holidays"),
    pays: on("pays", SLUG, "Some card payments fail"),
    slot: on("slot", SLUG, "Let customers pick a pickup time"),
    rose: on("rose", "flowers", "Valentine page with the rose boxes"),
    bred: on("bred", "recipes", "Sourdough recipe in both sizes"),
    card: on("card", SLUG, "Gift cards for the shop and online"),
    flyr: on("flyr", SLUG, "Flyer for the spring market"),
    sign: on("sign", SLUG, "Bigger text on the opening hours sign"),
    tags: on("tags", SLUG, "Price tags with the new logo"),
    mill: on("mill", "recipes", "Ask the mill for the spring flour prices"),
    vets: on("vets", OWN, "Find a vet for the cat near the shop"),
  };
  const make = (x: SampleTicket, status: string, o: Parameters<Board["ticket"]>[3]) => b.ticket(x.key, x.title, status, { board: x.board, ...o });
  make(t.hour, "review", {
    hoursAgo: 1, chat: ["Put our holiday opening hours on the website.", "The page is ready. One thing I need from you before it goes live."],
    form: [{ question: "Until when are we open on 24 December?", options: [{ label: "Until 14:00", recommended: true }, { label: "Until 17:00" }], multiSelect: false }],
    fields: { outcome: "needs_input", lastActivity: "Waits for the closing time on 24 December." },
  });
  make(t.rose, "review", {
    hoursAgo: 2, chat: ["Make a page for the rose boxes.", "I drew two covers for the page. Pick one, and tell me what goes on it."],
    form: [
      { question: "Which cover do you want on the page?", context: "Both show the three boxes with their prices. Only the picture on top differs.", options: [{ label: "Pink roses", description: "Warm, with the box in the middle", recommended: true, mockup: "cover-pink.html" }, { label: "Green leaves", description: "Calmer, the box stands at the side", mockup: "cover-green.html" }], multiSelect: false },
      { question: "Which boxes go on the page?", options: [{ label: "Small, 9 roses", recommended: true }, { label: "Medium, 16 roses", recommended: true }, { label: "Large, 25 roses" }], multiSelect: true },
      { question: "From which day can people order?", options: [{ label: "1 February", recommended: true }, { label: "7 February" }], multiSelect: false },
    ],
    outputs: { "mockups/cover-pink.html": cover("#f6c1cc", "#e77b93"), "mockups/cover-green.html": cover("#c9dfc4", "#6f9f78"), "words-for-the-page.md": `# Words for the page\n\n${"Fresh roses in a box, ready on 14 February. Order before noon and pick them up the same day.\n\n".repeat(30)}` },
    fields: { outcome: "needs_input", lastActivity: "Waits for the cover." },
  });
  make(t.tags, "review", {
    hoursAgo: 2, chat: ["Put the new logo on the price tags.", "The price tags have the new logo now."],
    fields: { outcome: "done", lastActivity: "The price tags have the new logo.", tryIt: tryIt("Open the price tags and print one.") },
  });
  make(t.pays, "review", {
    hoursAgo: 8, chat: ["Find out why some card payments fail.", "I can't open the payment provider's log without a login."],
    fields: { outcome: "blocked", lastActivity: "Needs a login for the payment provider to read its log." },
  });
  const plan = "## Goal\nCustomers buy a gift card for 25, 50 or 100 euros, online and in the shop.\n";
  make(t.card, "planning", {
    hoursAgo: 0.1, body: plan, chat: ["Plan the gift cards with me.", 'The plan is ready: three fixed amounts, online and in the shop.\n\n**Press Start work and I build it in one go.**\n\n<ckanban-replies>["Start work", "Change something first"]</ckanban-replies>'],
    proposal: { id: "tu_card", title: t.card.title, description: plan },
    fields: { cardWrite: JSON.stringify({ uuid: "tu_card", before: { title: "Gift cards", body: "" } }) },
  });
  make(t.flyr, "review", {
    hoursAgo: 0.2, chat: ["Make a flyer for the spring market.", "I start with the picture."],
    fields: { outcome: "failed", error: JSON.stringify("The run stopped because the connection was lost.") },
  });
  make(t.vets, "review", {
    hoursAgo: 0.3, chat: ["Find a vet for the cat near the shop.", "Two vets are within ten minutes. One question before I ask for a time."],
    form: [{ question: "Which day suits you for the vet?", options: [{ label: "Friday morning", recommended: true }, { label: "Monday afternoon" }], multiSelect: false }],
    fields: { outcome: "needs_input", lastActivity: "Waits for the day." },
  });
  // They come back by themselves: one from the chat with an older plan, and one on Tracking only.
  const check = (hours: number, note: string) => JSON.stringify({ dueAt: new Date(Date.now() + hours * 3600_000).toISOString(), note, cancelOnReply: false, setAt: new Date().toISOString() });
  make(t.mill, "planning", {
    hoursAgo: 0.1, body: "## Goal\nThe spring prices for flour are in the recipe book.\n", chat: ["Ask the mill for the spring prices.", "The mill hasn't answered yet. I look again later today, and write a reminder for you if there is still nothing."],
    fields: { cardWrite: JSON.stringify({ uuid: "tu_mill", before: { title: "Flour prices", body: "" } }), followUp: check(3, "Look for the mill's answer.") },
  });
  b.ticket("name", "Buy a short web address for the shop", "planning", {
    hoursAgo: 4, chat: ["Buy cornerbakery.example when it is free.", "It is still taken. I look again tomorrow."],
    fields: { tracking: JSON.stringify({ on: true, since: new Date(Date.now() - 24 * 3600_000).toISOString() }), followUp: check(24, "Look whether the web address is free.") },
  });
  // On Tracking only too, but it asks: it needs the user until they answer.
  b.ticket("shlf", "New shelves for the shop window", "review", {
    hoursAgo: 0.3, chat: ["Track the order for the shelves.", "The carpenter can only deliver on Friday.\n\n**Shall I say yes to Friday?**"],
    fields: { outcome: "needs_input", runEndedAt: new Date(Date.now() - 0.3 * 3600_000).toISOString(), tracking: JSON.stringify({ on: true, since: new Date(Date.now() - 48 * 3600_000).toISOString() }), followUp: check(20, "Look for the carpenter's answer.") },
  });
  make(t.slot, "ready", { hoursAgo: 1, work: working(["Read the order form", "Add the time slots", "Check it on a phone"], 1, ["src/order/form.ts", "src/order/slots.ts"]) });
  make(t.cart, "done", { hoursAgo: 0.4, fields: { lastActivity: "The cart stays as it was after a reload." } });
  make(t.bred, "done", { hoursAgo: 26, fields: { lastActivity: "Both sizes are in the recipe." } });
  make(t.sign, "done", { hoursAgo: 0.6, chat: ["Make the text on the opening hours sign bigger.", links], fields: { lastActivity: "Done and checked on phone and desktop." } });
  // Tickets that no chat handed out: only in the list on the right.
  b.ticket("wrap", "Gift wrap as an extra", "review", { board: "flowers", hoursAgo: 5, chat: ["Offer gift wrap.", "Gift wrap can be added to each order."], fields: { outcome: "done", tryIt: tryIt("Add gift wrap to an order.") } });
  b.ticket("menu", "Print version of the cake menu", "backlog", { hoursAgo: 72 });
  const day = 24 * 60;
  sampleChats(b.home, SLUG, id, [
    { bot: PIP, seenAgo: 30, said: [
      { ago: 2 * day + 60, user: "Can you put the sourdough recipe in both sizes in the recipe book?", reply: "Started on Recipe book.", handed: [t.bred] },
      { ago: 2 * day + 20, user: "website work goes to Codex from now on", reply: "OK, website work goes to @codex.", saved: "Website work goes to @codex" },
      { ago: day + 90, user: "What needs me?", reply: "Nothing right now. The sourdough recipe is done." },
      { ago: 9 * 60, user: "Some card payments fail since yesterday, find out why", reply: "Looking into it in a new ticket.", handed: [t.pays] },
      { ago: 200, user: "Two things: the holiday opening hours have to be on the website, and I'd like a Valentine page with the rose boxes.", reply: "Both started: the hours on Corner bakery, the rose boxes on Flower shop.", handed: [t.hour, t.rose], took: 21 },
      { ago: 100, user: "Look through the shop's mail and tell me what matters", reply: `Two mails matter. The flour comes on Thursday, and Nora wants 40 lemon tarts for Saturday. I wrote her a reply but haven't sent it:\n\n${TARTS.replace(/^/gm, "> ")}\n\nShall I send this reply to Nora?`, took: 25 },
      { ago: 90, user: "Let customers pick a time for their pickup. And the cart loses its cakes when I reload, that's the ticket from last week", reply: "The pickup time is a new ticket. The cart was done, so I opened it again with your words.", handed: [t.slot, t.cart], took: 18 },
      { ago: 80, user: "Where did you write down how we make the menu?", reply: links, took: 9 },
      { ago: 70, user: "The price tags still have the old logo", reply: "The new logo goes on them in a new ticket.", handed: [t.tags] },
      { ago: 45, user: "Remind me in 25 minutes to call the printer", reply: "I'll remind you at the time you said." },
      { ago: 28, user: "Plan gift cards, and make a flyer for the spring market", reply: "Both are new tickets: one plans the gift cards, one makes the flyer.", handed: [t.card, t.flyr] },
      { ago: 17, user: "Ask the mill what flour costs in spring", reply: "The recipe book asks them and looks for the answer.", handed: [t.mill] },
      { ago: 15, user: "The text on the opening hours sign is too small", reply: "Making it bigger in a new ticket.", handed: [t.sign] },
      { ago: 12, user: "The cat needs a vet, find one near the shop", reply: "That fits none of your boards, so it is on mine.", handed: [t.vets] },
      { ago: 3, user: "Order ribbon for the gift boxes", reply: 'The shop has two that fit. Which ribbon should I order?\n<ckanban-replies>["Order the green ribbon", "Order the cream ribbon"]</ckanban-replies>' },
    ], asked: [
      { ago: 100, row: 6, title: "Reply to Nora about the lemon tarts", question: "Shall I send this reply to Nora?", choices: ["Yes, send the reply to Nora", "Don't send it"], background: TARTS },
      { ago: 3, row: 15, title: "Ribbon for the gift boxes", question: "Which ribbon should I order?", choices: ["Order the green ribbon", "Order the cream ribbon"] },
    ], news: [
      { ago: day + 200, what: "done", ticket: t.bred },
      { ago: 8 * 60, what: "stuck", ticket: t.pays, text: "Needs a login for the payment provider to read its log." },
      { ago: 60, what: "asks", ticket: t.hour, text: "Until when are we open on 24 December?" },
      { ago: 20, what: "reminder", text: "Call the printer" },
      { ago: 2, what: "reminder", text: "Collect the display stands", legacy: true },
      { ago: 1, what: "reminder", text: `Confirm Saturday's order for the [spring market](https://example.com/market) before the bakery closes.\n\n- Check the prices for the lemon tarts.\n- Count the rose cakes and pack the boxes.\n- Send the final order to the market team.\n\n[Price list.txt](/api/attachments/${prices})\n[Market order.txt](/api/attachments/${order})` },
      { ago: 19, what: "done", ticket: t.cart },
      { ago: 18, what: "ready", ticket: t.tags, text: "Open the price tags and print one." },
      { ago: 9, what: "done", ticket: t.sign },
      { ago: 7, what: "stuck", ticket: t.flyr, text: "The run stopped because the connection was lost." },
      { ago: 6, what: "asks", ticket: t.vets, text: "Which day suits you for the vet?" },
      { ago: 5, what: "asks", ticket: t.rose, text: "Which cover do you want on the page?" },
      { ago: 4, what: "asks", ticket: t.card, text: "Press Start work and I build it in one go." },
    ] },
  ]);
}

/** A second teammate, and what the stand-ins say when Pip is told to ask her something. */
async function mira(d: Daemon): Promise<void> {
  const { fixtureBot } = await import("../test/contract/huddle-bots");
  const { asUser } = await import("../test/contract/user-browser");
  const who = fixtureBot(d, "mira", { provider: "claude" }, "Mira");
  const ask = "The price tags print too small to read from the counter. When can this be fixed?";
  writeFileSync(join(ROOT, "plan.json"), JSON.stringify([
    { match: "What did Pip", text: "Pip asked when the price tags can be fixed. I said today, after one test print." },
    { match: "you wrote to are through", text: "Mira can fix it today. The tag template uses the small size, and it needs one test print." },
    { match: ask, text: "The tag template uses the small size. I can fix it today; it needs one test print." },
    { match: "size labels", calls: [{ method: "POST", path: `/api/profiles/${SLUG}/tickets`, body: { title: "Size labels for the cake boxes", body: "[fake:labels]", status: "ready", mode: "auto", teammate: who } }], text: "Mira is on it." },
    { match: "Mira", calls: [{ method: "POST", path: "/api/chat-page/ask", body: { teammate: "Mira", message: ask } }], text: "I'm asking Mira." },
  ]));
  // Handed out by Pip and worked by Mira: its question stands in her chat, some seconds later.
  const form = [{ question: "How big should the size be on the label?", options: [{ label: "As big as the price", description: "Easy to read from the counter", recommended: true }, { label: "Half as big", description: "Leaves room for the name of the cake" }], multiSelect: false }];
  writeFileSync(join(ROOT, "scripts", "labels.json"), JSON.stringify([
    { status: "questions", summary: "Asked how big the size should be.", text: "The labels are drawn. One question before I print them.", tools: [{ id: "tu_labels", name: "mcp__ckanban__ask_questions", input: { questions: form } }] },
    { status: "done", summary: "The labels are printed.", text: "The labels are printed.", tryIt: "Look at a label from the counter." },
  ]));
  await asUser(d.url, "POST", `/api/chat-page/chats/${PIP}/messages`, { text: "Make size labels for the cake boxes", typed: true });
}

const GIFTS = "I looked at the box prices and last spring's orders. Three things decide how I set the **spring gift boxes** up:\n\n- The small box costs 1.20 euro, the large one 2.10 euro.\n- Last spring 62 people bought a box, most of them as a present.";
const GIFT_FORM = [
  { question: "Which boxes should we sell?", options: [{ label: "Small and large", description: "A present for one, or for a family", recommended: true }, { label: "Only small" }, { label: "Only large" }], multiSelect: false },
  { question: "What goes into a box?", options: [{ label: "Lemon tart" }, { label: "Butter biscuits" }, { label: "A jar of jam" }], multiSelect: true },
  { question: "When do they go on sale?", options: [{ label: "1 March", recommended: true }, { label: "15 March" }], multiSelect: false },
];
const boxes: SampleTicket = { key: "gbox", board: SLUG, title: "Spring gift boxes" };

function cardTickets(b: Board): void {
  moreBoards(b.home);
  b.ticket(boxes.key, boxes.title, "review", { hoursAgo: 1, chat: ["Plan the spring gift boxes", GIFTS], form: GIFT_FORM, fields: { teammate: PIP, outcome: "needs_input", lastActivity: "Three questions about the gift boxes." } });
  b.ticket("page", "Cake page with larger photos", "review", { hoursAgo: 4, chat: ["Show the cakes larger.", "The cake page shows three large photos in a row now."], fields: { teammate: PIP, outcome: "done", lastActivity: "Three large photos in a row." } });
  for (const [key, title] of [["old1", "Old prices on the cake page"], ["old2", "Poster for last summer"]]) b.ticket(key!, title!, "backlog", { board: "flowers", hoursAgo: 900 });
  sampleChats(b.home, SLUG, id, [{ bot: PIP, seenAgo: 30, said: [{ ago: 90, user: "What is open at the shop?", reply: "Only the cake page waits for your look.", took: 9 }], news: [] }]);
}

/** Pip's replies, each with one of the cards, made through the real calls of its tools. */
async function cards(d: Daemon): Promise<void> {
  const { asUser } = await import("../test/contract/user-browser");
  const { until } = await import("../test/contract/daemon");
  const at = `/api/chat-page/chats/${PIP}`;
  const card = (tool: string, input: object) => [{ method: "POST", path: `${at}/cards`, body: { tool, input } }];
  const replies: { asked: string; text: string; calls: object[]; tools?: object[] }[] = [
    { asked: "Any idea for the shop?", text: "One idea from the last orders: many people ask for a pickup time.", tools: [{ name: "Read", input: { file_path: "/shop/orders.csv" }, say: "I'm looking at the last orders first." }, { name: "Grep", input: { pattern: "pickup" }, say: "Many of them have a note. I'm counting the ones about **pickup**, and check that none of them is from last year." }],
      calls: card("propose_ticket", { profile: SLUG, title: "Let customers pick a pickup time", description: "Customers choose a 15 minute slot between 8:00 and 17:00 on the order page." }) },
    { asked: "Can we try the cake page another way, without losing this one?", text: "Yes, on a copy. Press the button and the first one stays as it is.", calls: card("propose_branch", { profile: SLUG, ticket: id("page"), reason: "Two photos in a row instead of three, with the price under each." }) },
    { asked: "We need somebody for the photos", text: "This is who I would add.", calls: card("propose_teammate", { name: "lumi", prompt: "You take care of the shop's photos.\nCheck that each one is sharp, bright and smaller than 300 KB.", why: "Photos came back in four tickets this month." }) },
    { asked: "And a group that looks at new pages together", text: "Two people are enough for that.", calls: card("propose_squad", { name: "page-check", label: "Page check", description: "Two people look at a new page before it goes live.", hostRules: "1. Each one reads the page alone.\n2. They compare notes.", roster: [{ role: "reader", focus: "Read it like a customer." }, { role: "tester", focus: "Try it on a phone." }], why: "You asked for a second look twice." }) },
    { asked: "Tell me when the flour price changes", text: "A small check can watch it.", calls: card("propose_automation", { name: "Flour price", summary: "Makes a ticket when the mill changes its price.", service: "The mill", passes: [], script: "export default async () => [];", everyMinutes: 60 }) },
    { asked: "Let a few people check the cake page", text: "I would ask two of them.", calls: card("propose_huddle", { profile: SLUG, ticket: id("page"), roster: [{ role: "reader", focus: "Is it clear what a cake costs?" }, { role: "tester", focus: "Does it work on a phone?" }], reason: "The page is new, and customers see it first." }) },
    { asked: "What can go on the flower shop's board?", text: "These two are long over.", calls: card("propose_delete", { profile: "flowers", ids: [id("old1"), id("old2")], reason: "Both are about last year." }) },
    { asked: "Keep how we write to customers", text: "I wrote it down as a text you can use in any ticket.", calls: card("propose_snippet", { name: "customer-mail", steps: "Write in short sentences.\nSay the price and the pickup time.\nEnd with the shop's name." }) },
    { asked: "Book the new card reader", text: "For that I need the key of the payment provider.", calls: card("ask_keys", { profile: SLUG, keys: [{ envName: "CARD_READER_KEY", label: "Card reader key", help: "needs read access" }], reason: "to book the card reader" }) },
    { asked: "Put the market days into my calendar", text: "The calendar isn't connected yet.", calls: card("ask_connection", { service: "calendar", reason: "I need it to add the market days." }) },
    { asked: "Answer Nora about the tarts", text: "This is what I would send her.", calls: [{ method: "POST", path: `${at}/sends`, body: { to: "Nora", where: "Gmail", about: "answers her question about Saturday", text: TARTS } }] },
    { asked: "Plan the spring gift boxes", text: GIFTS, tools: [{ name: "Read", input: { file_path: "/shop/box-prices.csv" }, say: "I'm checking what the boxes cost." }, { name: "Read", input: { file_path: "/shop/orders.csv" } }], calls: card("ask_questions", { title: boxes.title, questions: GIFT_FORM }) },
  ];
  writeFileSync(join(ROOT, "plan.json"), JSON.stringify([
    { match: "My answers", text: "Good, then I set the boxes up with exactly that. The first ones can be packed on Monday." },
    ...replies.map(({ asked, ...r }) => ({ match: asked, results: true, ...r })),
  ]));
  for (const [n, r] of replies.entries()) {
    await asUser(d.url, "POST", `${at}/messages`, { text: r.asked, typed: true });
    await until(async () => {
      const v = (await asUser(d.url, "GET", at)).data;
      return !v.chat.running && v.entries.filter((e: any) => e.kind === "reply").length >= n + 2;
    }, 30_000, r.asked);
  }
}

/** Work for Codex to hand over when it is removed: Gemini has none. */
async function ais(d: Daemon): Promise<void> {
  const { fixtureBot } = await import("../test/contract/huddle-bots");
  const { until } = await import("../test/contract/daemon");
  const codex = fixtureBot(d, "codex"), reviewer = fixtureBot(d, "reviewer", { provider: "codex" }, "Reviewer");
  fixtureBot(d, "gemini", null);
  const open = (board: string, title: string, teammate: string, says: string) =>
    send(d, "POST", `/api/profiles/${board}/tickets`, { title, body: says, teammate, mode: "auto", status: "ready" });
  await open(SLUG, "Opening hours on the home page", codex, "Say it on every page. RESULT-DONE");
  await open("flowers", "Price labels for the spring menu", codex, "All the new prices. SLEEP");
  await open("flowers", "Names for the new vases", reviewer, "Short ones. RESULT-DONE");
  await send(d, "POST", "/api/profiles/recipes/schedules", { name: "Weekly stock check", title: "Stock check", body: "What is running out?", cron: "0 9 * * 1", teammate: reviewer });
  await until(async () => (await d.api("GET", `/api/profiles/${SLUG}/tickets?scope=list`)).data.tickets.some((t: any) => t.status === "review"), 30_000, "Codex's first answer");
}

function huddleHost(b: Board): void {
  b.ticket("page", "New order page: is it ready for customers?", "review", {
    body: "Check the new order page together before it goes live.", hoursAgo: 2,
    chat: ["Get the new order page ready to go live.", "The order page is built. A last look by a few others would help before customers see it."],
    fields: { outcome: "done", lastActivity: "The order page is built and waits for a last look.", tryIt: tryIt("Open the order page and order a cake.") },
  });
  b.ticket("hols", "Holiday opening hours on every page", "backlog", { hoursAgo: 50 });
}

async function huddle(d: Daemon): Promise<void> {
  const { fixtureBot } = await import("../test/contract/huddle-bots");
  const { readFileSync } = await import("node:fs");
  const { until } = await import("../test/contract/daemon");
  const base = `/api/profiles/${SLUG}/huddles`;
  const seats = { pip: "Tests on a phone", codex: "Reads the code", gemini: "Checks the words" };
  const h = await send(d, "POST", base, {
    ticketId: id("page"), topic: "Is the new order page ready for customers?",
    roster: Object.entries(seats).map(([bot, role]) => ({ botId: fixtureBot(d, bot), handle: bot, role, prompt: `${role}.` })),
  });
  const saved = () => JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "huddles", `${h.id}.json`), "utf8"));
  const say = (from: string, text: string, kind?: string) => send(d, "POST", `${base}/${h.id}/messages`, { text, kind }, from === "you" ? undefined : {
    "x-ckanban-run": `${SLUG}/${id("page")}`, ...(from === "main" ? {} : { "x-ckanban-huddle-agent": `${h.id}/${from}/${saved().participants.find((p: any) => p.handle === from).token}` }),
  });
  // Their (stand-in) first turns end before they speak, so the messages stay in this order.
  await until(() => saved().participants.every((p: any) => p.status !== "working"), 20_000, "the teammates to join");
  await say("pip", "I ordered a cake on a phone. It works from start to end, but the Pay button is under the keyboard until I scroll.");
  await say("codex", "The code is fine. One gap: two people can take the last pickup time at the same moment.");
  await say("gemini", "The text reads well. \"Submit\" could be \"Order now\", which says what happens.");
  await say("you", "Good catches. The Pay button has to be fixed before we go live.");
  await send(d, "POST", `${base}/${h.id}/findings`, { action: "add", text: "The Pay button is hidden behind the keyboard on phones" });
}

/** The Chat page's chats, and who is on the team, are the user's alone, so these scenes' address answers as to the user
 *  (practice-user.ts). */
async function asUserSees(url: string): Promise<string> {
  const { chromeLink } = await import("../test/contract/user-browser");
  const p = Bun.spawn([chromeLink(), join(import.meta.dir, "practice-user.ts"), url, String(process.pid)], { stdout: "pipe", stderr: "inherit" });
  const { value } = await p.stdout.getReader().read();
  return new TextDecoder().decode(value).trim();
}

try {
  // Loaded now, with TMPDIR set, and only once it is known what to start.
  const { startAgentDaemon } = await import("../test/contract/huddle-bots");
  const server = picked ? [picked.bin, "dev"] : (await import("../test/contract/daemon")).DAEMON_CMD;
  mkdirSync(join(ROOT, "scripts"));
  // A new install has nobody yet.
  const start = name === "new" ? (await import("../test/contract/daemon")).startDaemon : startAgentDaemon;
  starting = start({
    cmd: command(server),
    // The stand-in saves its replies, with ids, like the real one: Rewind and Fork need both.
    // It would answer a wake of the Chat page with a line that says nothing, so none comes.
    env: { FAKE_SCRIPT_DIR: join(ROOT, "scripts"), FAKE_UUIDS: "1", FAKE_TRANSCRIPT: "1", CKANBAN_CHAT_WAKE_MS: "86400000", FAKE_PLAN_FILE: join(ROOT, "plan.json"), ...(planUse ? { CKANBAN_USAGE_URL: planUse.url } : {}) },
    before({ home, claudeDir, project }) {
      // Belt and braces: never a real folder.
      for (const p of [home, claudeDir, project]) if (!realpathSync(p).startsWith(`${ROOT}/`)) throw new Error(`refusing to use ${p}`);
      if (name === "new") return;
      const profile = join(home, "profiles", SLUG, "profile.json");
      mkdirSync(dirname(profile), { recursive: true });
      writeFileSync(profile, JSON.stringify({ name: "Corner bakery", slug: SLUG, path: project, baseBranch: "main", model: null, createdAt: "2026-09-01T08:00:00.000Z" }, null, 2) + "\n");
      // A board in use: no first-start notice (and, by its age, no Get started list).
      writeFileSync(join(home, "helper-state.json"), JSON.stringify({ noticeSeenAt: new Date().toISOString() }) + "\n");
      const b = new Board(home, claudeDir, project);
      scene.tickets(b);
      if (name === "mixed") dreams(b, home);
    },
  });
  board = await starting;
  if (stopping) await new Promise(() => {});
  writeFileSync(join(ROOT, "server.pid"), String(board.pid));
  await scene.after?.(board);
  const page = ["chat", "cards", "new", "ais"].includes(name) ? await asUserSees(board.url) : board.url;
  if (!stopping) console.log(`Practice board: ${page}/\nScene: ${name}. Stop it with: kill ${process.pid}`);
  await board.exited();
  if (!stopping) {
    console.error(`The practice board's server ended by itself:\n${board.log().split("\n").slice(-20).join("\n")}`);
    await stop(1);
  }
} catch (e) {
  if (!stopping) console.error(`The practice board didn't start: ${(e as Error).message}`);
  await stop(1);
}

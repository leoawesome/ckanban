// The Office scene holds still while the board updates and keeps the layout it was designed with: your desk strip on
// top, one row of seats per table, every table the same height, the side wall (shelf, Start work, planning corner)
// beside the floor on a computer and under it on a phone, and no text under 12px. It also checks that every way to
// act from the scene still asks the board the same thing (open, New ticket, Inbox, move by tap, drag, keys or a
// finger's hold). Layout needs a real browser engine (happy-dom has none), so this loads the look in headless Chrome
// (scripts/speedcheck/cdp.ts) with a fake kit snapshot and measures it.
// Skipped where no Chrome is installed. OFFICE_SHOTS=<folder> also saves a screenshot of each case there, and
// OFFICE_HTML=<file> measures another copy of the page (for a before/after comparison).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launchChrome, Page, type Chrome } from "../../../../../../scripts/speedcheck/cdp";
import { THEME_TOKENS } from "../../kit";

const chromeBin = findChrome();
const PAGE = process.env.OFFICE_HTML || join(import.meta.dir, "index.html");
const SHOTS = process.env.OFFICE_SHOTS || "";

/** The board's own colour tokens for a theme, read from the app's styles.css (light block, then dark block). */
function themeColors(mode: "light" | "dark"): Record<string, string> {
  // Comments out first: they name tokens too ("--accent: borders, rings...").
  const css = readFileSync(join(import.meta.dir, "../../../../app/styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const head = mode === "light" ? ':root, :root[data-theme="dark"] .card.is-pinned {' : ':root[data-theme="dark"], :root:not([data-theme="dark"]) .card.is-pinned {';
  const start = css.indexOf(head);
  const block = css.slice(start, css.indexOf("\n}", start));
  const out: Record<string, string> = {};
  for (const t of THEME_TOKENS) {
    const m = block.match(new RegExp(`--${t}:\\s*([^;]+);`));
    if (m) out[t] = m[1]!.trim();
  }
  return out;
}

const LONG = "Waiting for background tests to finish before it moves on";
type Words = "quiet" | "busy";
type Mode = "light" | "dark";

function task(id: string, role: string, title: string, doing: string | null, extra = {}) {
  return { id, title, role, state: "working", account: "B", mood: "working", doing, needsYou: false, ...extra };
}
const plan = (done: number, all: number) => Array.from({ length: all }, (_, i) => ({ text: `Step ${i}`, state: i < done ? "done" : i === done ? "doing" : "todo" }));
const feature = (id: string, title: string, tasks: ReturnType<typeof task>[], extra = {}) => ({
  id, title, column: "in_progress", working: true, account: "A", mood: "working", doing: null, needsYou: false,
  tasks, tasksMore: 0, tasksTotal: tasks.length, tasksDone: 0, step: null, note: null, plan: [], ...extra,
});
const base = (mode: Mode) => ({ type: "board", kit: 4, theme: { mode, colors: themeColors(mode), font: "" }, featuresMore: 0, limits: {} });

/** Four tables: only the lead; the lead and one task; the lead, three tasks and "+N more"; a lead with its own line.
 *  "busy" changes every word (long titles and lines where there were none, a question chip, none where there were). */
function snapshot(mode: Mode, words: Words) {
  const q = words === "quiet";
  return {
    ...base(mode),
    features: [
      feature("f-a", "Only the lead", [], { doing: q ? null : LONG, step: q ? null : "Build the thing", plan: q ? [] : plan(2, 5) }),
      feature("f-b", q ? "Lead and one task" : "Lead and one task, with a much longer title that wraps over two lines and more", [task("b1", "fix", q ? "Fix: short" : "Office: tables keep one size, no more jumping between one and two rows", q ? LONG : null)], { needsYou: !q, note: q ? null : LONG }),
      feature("f-c", "Lead, three tasks and more", [task("c1", "build", "Build it", q ? "Short" : LONG), task("c2", "test", q ? "Test" : "Test every case of the new layout at phone and desktop sizes", q ? null : LONG), task("c3", "review", "Review", q ? null : LONG, { needsYou: !q, state: q ? "working" : "needs_you" }), task("c4", "build", "More", null)], { tasksMore: 2, column: q ? "in_progress" : "review" }),
      feature("f-d", "A lead with its own line", [], { doing: q ? LONG : null }),
      { ...feature("f-p", "A feature in planning", [], { doing: q ? null : LONG }), column: "planning" },
    ],
    solo: {
      count: 3, counts: { planning: 1, queued: 1, in_progress: 1 },
      items: [
        { id: "s1", title: q ? "Short" : "A single ticket with a long title on its sign", place: "in_progress", state: "working", mood: "working", doing: q ? null : LONG, needsYou: false, account: "A" },
        { id: "s2", title: "Queued ticket", place: "queued", state: "waiting", mood: "idle", doing: null, needsYou: q, account: null },
        { id: "s3", title: q ? "Plan" : "A single ticket being planned, long", place: "planning", state: "working", mood: "working", doing: q ? LONG : null, needsYou: !q, account: "B" },
      ],
    },
    columns: [{ id: "backlog", count: 2 }],
    backlog: { count: 2, items: [{ id: "n1", title: q ? "A note on the shelf" : "A note on the shelf with a long title that wraps to two lines" }, { id: "n2", title: "Another note" }] },
    needsYou: { count: 1, items: [{ id: "s3", title: q ? "A single ticket being planned" : "A single ticket being planned, with a much longer title here", why: "Needs you" }] },
    review: { count: 1, items: [{ id: "r1", title: "Ready to check" }] },
    done: { count: 12, recent: [] },
  };
}

/** A busy day: six features (one in Review, one whose task has a question), single tickets at work and queued,
 *  five letters, a full shelf. */
function busyBoard(mode: Mode) {
  const crew = (p: string, n: number) => [
    task(`${p}1`, "build", "Office: build the new look from the study mockup, in one pass", "Running bun test"),
    task(`${p}2`, "explore", "Study the Office look: what to improve so it looks and feels good", "Reading office-study.md"),
    task(`${p}3`, "fix", "Fix the header switch so Board and Office never shrink", null),
    task(`${p}4`, "test", "Full test run of the feature copy before it lands", null),
  ].slice(0, n);
  return {
    ...base(mode),
    features: [
      feature("b-a", "Make it more gamify", crew("a", 4), { tasksMore: 3, tasksDone: 14, tasksTotal: 21, step: "Build the new Office look", plan: plan(5, 7) }),
      feature("b-b", "Alerts: open and resume the waiting task; Got it becomes Stop reminders", crew("b", 0), { column: "review", working: false, needsYou: true, mood: "waiting", tasksDone: 9, tasksTotal: 9, note: "All on main; waiting for a live sign-in check", plan: plan(7, 7) }),
      feature("b-c", "One ckanban connection list that every AI and automation can use", [task("c1", "build", "Connections: one list for every AI", null, { state: "needs_you", needsYou: true, mood: "waiting" }), ...crew("c", 1)], { needsYou: true, tasksDone: 3, tasksTotal: 6, step: "Ask which list to keep", plan: plan(2, 5) }),
      feature("b-d", "X + Threads: answer every message", crew("d", 2), { tasksDone: 1, tasksTotal: 3, step: "Daily replies", plan: plan(1, 4) }),
      feature("b-e", "Board browsers for every AI", crew("e", 1), { tasksDone: 0, tasksTotal: 1, note: "Copying logins" }),
      feature("b-f", "Shared browsers: own tab per task", [], { tasksDone: 0, tasksTotal: 0, doing: "Reading the plan" }),
      { ...feature("b-p", "Point at a web page part to fix it", []), column: "planning", working: false, mood: "thinking" },
    ],
    solo: {
      count: 4, counts: { planning: 1, queued: 1, in_progress: 2 },
      items: [
        { id: "so1", title: "Rename the export button", place: "in_progress", state: "working", mood: "working", doing: "Editing App.tsx", needsYou: false, account: "A" },
        { id: "so2", title: "Why does the phone search jump?", place: "in_progress", state: "needs_you", mood: "waiting", doing: null, needsYou: true, account: "B" },
        { id: "so3", title: "DeepSeek as another AI: through Pi or DeepSeek Harness (dsh)", place: "queued", state: "waiting", mood: "idle", doing: null, needsYou: false, account: null },
        { id: "so4", title: "Weekly backup of the board folder", place: "planning", state: "working", mood: "thinking", doing: null, needsYou: false, account: "A" },
      ],
    },
    columns: [{ id: "backlog", count: 9 }, { id: "planning", count: 2 }],
    backlog: { count: 9, items: Array.from({ length: 7 }, (_, i) => ({ id: `bn${i}`, title: ["Point at a web page part to fix it", "DeepSeek as another AI: through Pi or DeepSeek Harness (dsh)", "Sounds when a feature lands", "Dark mode for the menu bar app", "Export a ticket as a PDF", "Phone: swipe a card to Done", "Shorter run summaries"][i] })) },
    needsYou: { count: 4, items: [
      { id: "b-b", title: "Alerts: open and resume the waiting task; Got it becomes Stop reminders", why: "Ready for review" },
      { id: "c1", title: "Connections: one list for every AI", why: "Questions for you" },
      { id: "so2", title: "Why does the phone search jump?", why: "Questions for you" },
      { id: "x9", title: "Sign in to X again in the Kanban browser", why: "Sign-in needed" },
    ] },
    review: { count: 2, items: [{ id: "b-b", title: "Alerts: open and resume the waiting task; Got it becomes Stop reminders" }, { id: "rv2", title: "Look tickets show on every board" }] },
    done: { count: 1464, recent: [{ id: "d1", title: "Office tables keep one size", feature: true }, { id: "d2", title: "Shipping moment", feature: true }] },
  };
}

function emptyBoard(mode: Mode) {
  return {
    ...base(mode), features: [], solo: { count: 0, counts: { planning: 0, queued: 0, in_progress: 0 }, items: [] },
    columns: [{ id: "backlog", count: 0 }], backlog: { count: 0, items: [] },
    needsYou: { count: 0, items: [] }, review: { count: 0, items: [] }, done: { count: 0, recent: [] },
  };
}

const FACE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#e8763a"/></svg>')}`;
const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M5 12h14"/></svg>';
const PICTURES = {
  type: "pictures", kit: 4,
  claude: { name: "Claude", tileColors: { a: "#fbf1e3", b: "#f1dcc0" } },
  moods: Object.fromEntries(["idle", "thinking", "working", "waiting", "done", "failed"].map((m) => [m, { flat: FACE, strip: null }])),
  roles: Object.fromEntries(["build", "fix", "test", "explore", "review"].map((r) => [r, { name: { build: "Builder", fix: "Fixer", test: "Tester", explore: "Explorer", review: "Reviewer" }[r], color: "", icon: ICON }])),
};

type Box = { x: number; y: number; w: number; h: number };
type Measure = {
  tables: Record<string, Box>; seatRows: Record<string, number>; seatWidths: Record<string, number[]>; foxes: Box[]; deskFoxes: Box[]; planners: Box[]; desks: Box[];
  desk: Box; floor: Box; side: Box; shelf: Box; mat: Box; plan: Box; scrollW: number; smallText: string[];
};

const MEASURE = `(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) }; };
  const tables = {}, seatRows = {}, seatWidths = {};
  for (const z of document.querySelectorAll(".tables > .zone[data-feature]")) {
    tables[z.dataset.feature] = box(z);
    const seats = [...z.querySelectorAll(".seats > .fox")].map(box);
    seatRows[z.dataset.feature] = new Set(seats.map((f) => f.y)).size;
    seatWidths[z.dataset.feature] = [...new Set(seats.map((f) => f.w))];
  }
  // Every text the scene draws, at its own size: none under 12px.
  const smallText = [];
  const walk = document.createTreeWalker(document.getElementById("stage"), NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!n.textContent.trim() || !n.parentElement.getClientRects().length) continue;
    const px = parseFloat(getComputedStyle(n.parentElement).fontSize);
    if (px < 12) smallText.push(px + "px: " + n.textContent.trim().slice(0, 30));
  }
  return {
    tables, seatRows, seatWidths,
    foxes: [...document.querySelectorAll(".tables .seats .fox")].map(box),
    deskFoxes: [...document.querySelectorAll(".desks .fox")].map(box),
    planners: [...document.querySelectorAll(".planners .fox")].map(box),
    desks: [...document.querySelectorAll(".solo-desk")].map(box),
    desk: box(document.querySelector(".desk")), floor: box(document.querySelector(".floor")), side: box(document.querySelector(".side")),
    shelf: box(document.querySelector(".shelf")), mat: box(document.querySelector(".mat")), plan: box(document.querySelector(".plan")),
    scrollW: document.documentElement.scrollWidth, smallText,
  };
})()`;

let chrome: Chrome | null = null;
let page: Page | null = null;
let dir = "";

beforeAll(async () => {
  if (!chromeBin) return;
  dir = mkdtempSync(join(tmpdir(), "office-layout-"));
  chrome = await launchChrome(chromeBin, join(dir, "profile"));
  page = await Page.open(chrome);
  // The look talks to its parent; loaded on its own, its parent is its own window, so a postMessage from the page
  // itself is "the board", and what the look asks the board for comes back to the page (kept in window.asks).
  writeFileSync(join(dir, "office.html"), readFileSync(PAGE, "utf8"));
}, 30_000);

afterAll(() => {
  page?.close();
  chrome?.proc.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Load the look at a size and send it a snapshot; `name` saves a screenshot when OFFICE_SHOTS is set. */
async function show(width: number, height: number, snap: object, name: string): Promise<Measure> {
  const p = page!;
  await p.size(width, height, width < 720);
  await p.goto(`file://${join(dir, "office.html")}`);
  await p.waitFor("document.readyState === 'complete' && document.getElementById('stage')");
  await p.eval(`window.asks = []; addEventListener("message", (e) => { if (e.data && ["open", "new", "move", "drag"].includes(e.data.type)) asks.push(e.data); });
    postMessage(${JSON.stringify(PICTURES)}, "*"); postMessage(${JSON.stringify(snap)}, "*")`);
  await p.waitFor("!document.getElementById('stage').hidden && document.querySelector('.desk')");
  // Two frames, so the pictures' redraw and the fonts are in.
  await p.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  if (SHOTS) {
    // Device scale 1, as the board draws the look's frame.
    await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 720 });
    await p.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    await p.screenshot(join(SHOTS, `office-${name}-${width}.png`));
    await p.send("Emulation.setDeviceMetricsOverride", { width, height: Math.max(height, await p.eval<number>("document.documentElement.scrollHeight")), deviceScaleFactor: 1, mobile: width < 720 });
    await p.screenshot(join(SHOTS, `office-${name}-${width}-full.png`));
    await p.size(width, height, width < 720);
  }
  expect(p.takeErrors()).toEqual([]);
  return p.eval<Measure>(MEASURE);
}

const SIZES: [number, number][] = [[360, 780], [390, 844], [1280, 800], [1440, 900]];
const widths = (bs: Box[]) => [...new Set(bs.map((b) => b.w))];
const heights = (bs: Box[]) => [...new Set(bs.map((b) => b.h))];

/** What holds at every size, for every board. */
function sound(m: Measure, w: number) {
  const phone = w < 720;
  // Every feature table has the same height and one row of seats.
  expect(heights(Object.values(m.tables)).length).toBeLessThanOrEqual(1);
  for (const rows of Object.values(m.seatRows)) expect(rows).toBe(1);
  // A fox's width never follows its words: seats at a table share its width, at most 92px (80 on a phone), and
  // shrink only when the table is narrow.
  for (const ws of Object.values(m.seatWidths)) expect(ws).toHaveLength(1);
  expect(heights(m.foxes).length).toBeLessThanOrEqual(1);
  for (const f of m.foxes) expect(f.w).toBeLessThanOrEqual(phone ? 80 : 92);
  expect(widths(m.planners).length).toBeLessThanOrEqual(1);
  expect(widths(m.deskFoxes).length).toBeLessThanOrEqual(1);
  expect(heights(m.desks).length).toBeLessThanOrEqual(1);
  // Your desk comes first; the side wall sits beside the floor on a computer (about 300px), under it on a phone.
  expect(m.desk.y).toBe(0);
  expect(m.floor.y).toBeGreaterThanOrEqual(m.desk.y + m.desk.h - 1);
  if (phone) expect(m.side.y).toBeGreaterThanOrEqual(m.floor.y + m.floor.h - 1);
  else {
    expect(m.side.x).toBeGreaterThanOrEqual(m.floor.x + m.floor.w - 1);
    expect(Math.abs(m.side.w - 300)).toBeLessThanOrEqual(6);
  }
  // No sideways scroll, and no text under 12px.
  expect(m.scrollW).toBeLessThanOrEqual(w);
  expect(m.smallText).toEqual([]);
}

describe.skipIf(!chromeBin)("Office layout", () => {
  for (const [w, h] of SIZES) {
    for (const mode of ["light", "dark"] as const) {
      test(`${w}x${h} ${mode}: one size for every table, unchanged when the words change`, async () => {
        const quiet = await show(w, h, snapshot(mode, "quiet"), `words-quiet-${mode}`);
        const busy = await show(w, h, snapshot(mode, "busy"), `words-busy-${mode}`);
        for (const m of [quiet, busy]) {
          sound(m, w);
          expect(Object.keys(m.tables)).toHaveLength(4);
          expect(m.foxes).toHaveLength(8);
        }
        // The words changed everywhere (titles, lines, a question, Review); nothing moved.
        expect(busy.tables).toEqual(quiet.tables);
        expect(busy.foxes).toEqual(quiet.foxes);
        expect(busy.desks).toEqual(quiet.desks);
        expect(busy.planners).toEqual(quiet.planners);
        expect(busy.desk).toEqual(quiet.desk);
        expect([busy.side, busy.shelf, busy.mat, busy.plan]).toEqual([quiet.side, quiet.shelf, quiet.mat, quiet.plan]);
      }, 30_000);

      test(`${w}x${h} ${mode}: a busy day and an empty board`, async () => {
        const p = page!;
        const busy = await show(w, h, busyBoard(mode), `busy-${mode}`);
        sound(busy, w);
        expect(Object.keys(busy.tables)).toHaveLength(6);
        // One count on the desk, up to 3 letters then "+N more"; Review reads as done, a question as a question.
        expect(await p.eval<string>("document.querySelector('.desk-head small').textContent")).toBe("5 wait on you on this board · Inbox, all boards");
        // (2 fit beside the rest at 1280 and 1440, 3 from 1680 up and 3 stacked on a phone.)
        const room = w < 720 ? 3 : 2;
        expect(await p.eval<number>("document.querySelectorAll('.letters .letter').length")).toBe(room);
        expect(await p.eval<string>("document.getElementById('letters-more').textContent")).toBe(`+${5 - room} more`);
        expect(await p.eval<string>("document.querySelector('[data-feature=\"b-b\"] .chip').textContent")).toBe("Ready for you to check");
        expect(await p.eval<string>("document.querySelector('[data-feature=\"b-b\"] .fox .bubble').textContent")).toBe("Done, your turn");
        expect(await p.eval<boolean>("!!document.querySelector('[data-feature=\"b-b\"] .coin.c') && !document.querySelector('[data-feature=\"b-b\"] .coin.q')")).toBe(true);
        expect(await p.eval<boolean>("document.querySelector('[data-feature=\"b-c\"]').classList.contains('asks')")).toBe(true);
        expect(await p.eval<string>("document.querySelector('[data-feature=\"b-c\"] .chip').textContent")).toBe("?Has a question for you");
        // Bubbles say what a task is for; the live step is in its hover title.
        expect(await p.eval<string[]>("[...document.querySelectorAll('[data-feature=\"b-a\"] .fox .bubble')].map((b) => b.textContent)"))
          .toEqual(["Leading the crew", "Build the new look from the study mockup", "Study the Office look", "Fix the header switch so Board and Office never shrink"]);
        expect(await p.eval<string>("document.querySelector('.fox[data-id=\"a1\"]').title")).toBe("Running bun test");
        expect(await p.eval<string>("document.querySelector('[data-id=\"more-b-a\"]').textContent")).toBe("+4 more");
        // Two features share a computer's floor (auto-fit), one per row on a phone.
        const xs = new Set(Object.values(busy.tables).map((b) => b.x));
        expect(xs.size).toBe(w < 720 ? 1 : w >= 1440 ? 3 : 2);

        const empty = await show(w, h, emptyBoard(mode), `empty-${mode}`);
        sound(empty, w);
        expect(await p.eval<string>("document.querySelector('.calm').textContent")).toContain("Calm desk");
        expect(await p.eval<string>("document.querySelector('.tables .free h3').textContent")).toBe("Free table");
        // The planning corner is one line when nobody is in it.
        expect(empty.plan.h).toBeLessThanOrEqual(80);
      }, 30_000);
    }
  }
});

describe.skipIf(!chromeBin)("Office actions ask the board as before", () => {
  const asks = () => page!.eval<any[]>("window.asks.splice(0)");
  const el = (sel: string) => page!.rect(`document.querySelector(${JSON.stringify(sel)})`);
  /** Wait for what the look asked to arrive (a message comes a moment after the tap), or a short while for none. */
  const settle = async (type = "") => { await page!.waitFor(`window.asks.some((m) => ${JSON.stringify(type)} === "" || m.type === ${JSON.stringify(type)})`, 400); await Bun.sleep(30); };

  test("desktop: open, New ticket, Inbox, more, Start, drag to start, plan and reorder, Alt+arrows, the moved answer", async () => {
    const p = page!;
    await show(1280, 800, busyBoard("light"), "actions");
    await asks();
    const tapOn = async (sel: string) => { const r = await el(sel); expect(r).not.toBeNull(); await p.click(r!); await settle(); return asks(); };
    expect(await tapOn('.fox[data-id="a1"]')).toEqual([{ type: "open", what: "chat", id: "a1" }]);
    expect(await tapOn('[data-id="table-b-a"]')).toEqual([{ type: "open", what: "chat", id: "b-a" }]);
    expect(await tapOn('[data-id="more-b-a"]')).toEqual([{ type: "open", what: "chat", id: "b-a" }]);
    expect(await tapOn('[data-id="mail-c1"]')).toEqual([{ type: "open", what: "ticket", id: "c1" }]);
    expect(await tapOn("#inbox")).toEqual([{ type: "open", what: "inbox" }]);
    expect(await tapOn("#new-ticket")).toEqual([{ type: "new" }]);
    expect(await tapOn('.fox[data-id="so1"]')).toEqual([{ type: "open", what: "ticket", id: "so1" }]);
    expect(await tapOn('[data-id="note-bn1"]')).toEqual([{ type: "drag" }, { type: "open", what: "ticket", id: "bn1" }]);
    // "+N more" letters shows them all, then fewer again.
    await tapOn("#letters-more");
    expect(await p.eval<number>("document.querySelectorAll('.letters .letter').length")).toBe(5);
    await tapOn("#letters-more");
    expect(await p.eval<number>("document.querySelectorAll('.letters .letter').length")).toBe(2);

    // The Start button: the note waits faded, says Queued only after the board's answer.
    expect(await tapOn('[data-id="go-bn0"]')).toEqual([{ type: "move", id: "bn0", to: "ready", before: null }]);
    expect(await p.eval<boolean>("document.querySelector('[data-note=\"bn0\"]').classList.contains('waits')")).toBe(true);
    expect(await p.eval<string>("document.getElementById('said').textContent")).toBe("");
    await p.eval(`postMessage({ type: "moved", id: "bn0", to: "ready", ok: true }, "*")`);
    await p.waitFor("document.getElementById('said').textContent === 'Queued: Point at a web page part to fix it'");
    expect(await p.eval<string>("document.getElementById('said').textContent")).toBe("Queued: Point at a web page part to fix it");
    // A refused one goes back with a short line.
    await tapOn('[data-id="go-bn1"]');
    await p.eval(`postMessage({ type: "moved", id: "bn1", to: "ready", ok: false, why: "It left Backlog." }, "*")`);
    await p.waitFor("!document.getElementById('said-line').hidden");
    expect(await p.eval<string>("document.getElementById('said-line').textContent")).toBe("Not moved. It left Backlog.");

    // Drags: onto Start work, onto the planning corner, and along the shelf.
    const dragTo = async (from: string, to: string, dy = 0) => {
      const b = await el(to), a = await el(from);
      await p.drag(a!, { x: b!.x, y: b!.y + dy });
      await settle("move");
      return (await asks()).filter((m) => m.type === "move");
    };
    expect(await dragTo('[data-id="note-bn2"]', ".mat")).toEqual([{ type: "move", id: "bn2", to: "ready", before: null }]);
    expect(await dragTo('[data-id="note-bn3"]', ".plan")).toEqual([{ type: "move", id: "bn3", to: "planning", before: null }]);
    expect(await dragTo('[data-id="note-bn5"]', '[data-note="bn4"]', -10)).toEqual([{ type: "move", id: "bn5", to: "backlog", before: "bn4" }]);

    // Alt+Up and Alt+Down on a focused note.
    await p.eval(`document.querySelector('[data-id="note-bn4"]').focus()`);
    await p.key("ArrowUp", 1);
    await p.key("ArrowDown", 1);
    await p.waitFor("window.asks.filter((m) => m.type === 'move').length >= 2", 400);
    expect((await asks()).filter((m) => m.type === "move")).toEqual([
      { type: "move", id: "bn4", to: "backlog", before: "bn3" },
      { type: "move", id: "bn4", to: "backlog", before: "bn6" },
    ]);
    // A new snapshot keeps focus on the same note.
    await p.eval(`postMessage(${JSON.stringify(busyBoard("light"))}, "*")`);
    expect(await p.eval<string>("document.activeElement.dataset.id")).toBe("note-bn4");
  }, 30_000);

  test("phone: a finger holds a note to pick it up, and a swipe still scrolls", async () => {
    const p = page!;
    await show(390, 844, busyBoard("light"), "actions-phone");
    await asks();
    const touch = (type: string, x?: number, y?: number) => p.send("Input.dispatchTouchEvent", { type, touchPoints: x == null ? [] : [{ x, y }] });
    const hold = async (from: string, to: string, ms: number) => {
      const b = await el(to); // scrolls the target into view first
      const a = await el(from);
      await touch("touchStart", a!.x, a!.y);
      await Bun.sleep(ms);
      for (let i = 1; i <= 10; i++) { await touch("touchMove", a!.x + ((b!.x - a!.x) * i) / 10, a!.y + ((b!.y - a!.y) * i) / 10); await Bun.sleep(20); }
      await touch("touchEnd");
      await settle("move");
      return (await asks()).filter((m) => m.type === "move");
    };
    expect(await hold('[data-id="note-bn4"]', ".mat", 450)).toEqual([{ type: "move", id: "bn4", to: "ready", before: null }]);
    // No hold: a swipe, nothing moves.
    expect(await hold('[data-id="note-bn5"]', ".mat", 0)).toEqual([]);
    const tap = async (sel: string) => { const r = await el(sel); await p.tap(r!); await settle(); return (await asks()).filter((m) => m.type !== "drag"); };
    expect(await tap('.fox[data-id="a2"]')).toEqual([{ type: "open", what: "chat", id: "a2" }]);
    expect(await tap('[data-id="mail-b-b"]')).toEqual([{ type: "open", what: "ticket", id: "b-b" }]);
    expect(await tap("#new-ticket")).toEqual([{ type: "new" }]);
  }, 30_000);
});

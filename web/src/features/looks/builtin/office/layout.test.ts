// The Office scene holds still while the board updates and keeps the layout it was designed with: the back wall with a
// live clock, one row of seats per table, every table the same height in every state, Next up as a cork board beside
// the floor on a computer and a closed drawer on a phone, the Shipped shelf under the floor, no sideways scroll and no
// text under 12px. It also checks that every way to act from the scene still asks the board the same thing (open, New
// ticket, move by tap, drag, keys, the phone's hold and ⋯ menu), and that the look never opens the Inbox. Layout needs a
// real browser engine (happy-dom has none), so this loads the look in headless Chrome (scripts/speedcheck/cdp.ts) with
// a fake kit snapshot and a fake clock, and measures it.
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
/** The look's fake clock in light and dark shots (day and evening), and a time some minutes before it. */
const clockFor = (mode: Mode) => (mode === "dark" ? "2026-12-15T21:30:00" : "2026-12-15T10:30:00");
let agoMode: Mode = "light";
/** A start time `min` minutes before the fake clock, written in local time (no zone) as the page reads its clock. */
const ago = (min: number) => {
  const [hh, mm] = clockFor(agoMode).slice(11, 16).split(":").map(Number);
  const t = hh! * 60 + mm! - min;
  return `2026-12-15T${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}:00`;
};

function task(id: string, role: string, title: string, doing: string | null, extra = {}) {
  return { id, title, role, state: "working", account: "B", mood: "working", doing, needsYou: false, startedAt: null as string | null, ...extra };
}
const plan = (done: number, all: number) => Array.from({ length: all }, (_, i) => ({ text: `Step ${i}`, state: i < done ? "done" : i === done ? "doing" : "todo" }));
const feature = (id: string, title: string, tasks: ReturnType<typeof task>[], extra = {}) => ({
  id, title, column: "in_progress", working: true, account: "A", mood: "working", doing: null, needsYou: false,
  tasks, tasksMore: 0, tasksTotal: tasks.length, tasksDone: 0, step: null, note: null, plan: [], ...extra,
});
const base = (mode: Mode) => ({ type: "board", kit: 4, theme: { mode, colors: themeColors(mode), font: "" }, featuresMore: 0, limits: { items: 10 } });

/** Four feature tables and a table of single tickets: only the lead; the lead and one task; the lead, three tasks and
 *  "+N more"; a lead with its own line. "busy" changes every word (long titles and lines where there were none, a
 *  question chip, Review, none where there were) and who waits on you. */
function snapshot(mode: Mode, words: Words) {
  agoMode = mode;
  const q = words === "quiet";
  return {
    ...base(mode),
    features: [
      feature("f-a", "Only the lead", [], { doing: q ? null : LONG, step: q ? null : "Build the thing", plan: q ? [] : plan(2, 5) }),
      feature("f-b", q ? "Lead and one task" : "Lead and one task, with a much longer title that wraps over two lines and more", [task("b1", "fix", q ? "Fix: short" : "Office: tables keep one size, no more jumping between one and two rows", q ? LONG : null)], { needsYou: !q, note: q ? null : LONG }),
      feature("f-c", "Lead, three tasks and more", [task("c1", "build", "Build it", q ? "Short" : LONG, { startedAt: ago(12) }), task("c2", "test", q ? "Test" : "Test every case of the new layout at phone and desktop sizes", q ? null : LONG), task("c3", "review", "Review", q ? null : LONG, { needsYou: !q, state: q ? "working" : "needs_you" }), task("c4", "build", "More", null)], { tasksMore: 2, column: q ? "in_progress" : "review", tasksTotal: q ? 4 : 14, tasksDone: q ? 0 : 9 }),
      feature("f-d", "A lead with its own line", [], { doing: q ? LONG : null }),
      { ...feature("f-p", "A feature in planning", [], { doing: q ? null : LONG }), column: "planning" },
    ],
    solo: {
      count: 3, counts: { planning: 1, queued: 1, in_progress: 1 },
      items: [
        { id: "s1", title: q ? "Short" : "A single ticket with a long title on its sign", place: "in_progress", state: q ? "working" : "needs_you", mood: "working", doing: q ? null : LONG, needsYou: !q, account: "A" },
        { id: "s2", title: "Queued ticket", place: "queued", state: "waiting", mood: "idle", doing: null, needsYou: false, account: null },
        { id: "s3", title: q ? "Plan" : "A single ticket being planned, long", place: "planning", state: "working", mood: "working", doing: q ? LONG : null, needsYou: !q, account: "B" },
      ],
    },
    columns: [{ id: "backlog", count: 2 }],
    backlog: { count: 2, items: [{ id: "n1", title: q ? "A note on the shelf" : "A note on the shelf with a long title that wraps to two lines" }, { id: "n2", title: "Another note" }] },
    needsYou: q ? { count: 0, items: [] } : { count: 2, items: [{ id: "b1", title: "Office: tables keep one size", why: "Questions for you" }, { id: "s1", title: "A single ticket", why: "Questions for you" }] },
    review: { count: 1, items: [{ id: "r1", title: "Ready to check" }] },
    done: { count: 12, recent: [{ id: "d1", title: q ? "Short" : "A shipped ticket with a title long enough to need three lines on its book" }] },
  };
}

/** A busy day: six features (one in Review, one whose task has a question), single tickets at work and queued,
 *  ten notes sent of twelve, a few books. */
function busyBoard(mode: Mode) {
  agoMode = mode;
  const crew = (p: string, n: number) => [
    task(`${p}1`, "build", "Office: build the new look from the study mockup, in one pass", "Running bun test", { startedAt: ago(23) }),
    task(`${p}2`, "explore", "Study the Office look: what to improve so it looks and feels good", "Reading office-study.md", { startedAt: ago(5) }),
    task(`${p}3`, "fix", "Fix the header switch so Board and Office never shrink", null, { state: "waiting", mood: "idle" }),
    task(`${p}4`, "test", "Full test run of the feature copy before it lands", null, { state: "waiting", mood: "idle" }),
  ].slice(0, n);
  return {
    ...base(mode),
    features: [
      feature("b-a", "Make it more gamify", crew("a", 4), { tasksMore: 3, tasksDone: 14, tasksTotal: 21, step: "Build the new Office look", plan: plan(5, 7) }),
      feature("b-b", "Alerts: open and resume the waiting task; Got it becomes Stop reminders", crew("b", 0), { column: "review", working: false, needsYou: true, mood: "waiting", tasksDone: 9, tasksTotal: 9, note: "All on main; waiting for a live sign-in check", plan: plan(7, 7) }),
      feature("b-c", "One ckanban connection list that every AI and automation can use", [task("c1", "build", "Connections: one list for every AI", null, { state: "needs_you", needsYou: true, mood: "waiting" }), ...crew("c", 1)], { needsYou: true, tasksDone: 3, tasksTotal: 6, step: "Ask which list to keep", plan: plan(2, 5) }),
      feature("b-d", "X + Threads: answer every message", crew("d", 2), { tasksDone: 1, tasksTotal: 3, step: "Daily replies", plan: plan(1, 4) }),
      feature("b-e", "Board browsers for every AI", crew("e", 1), { tasksDone: 0, tasksTotal: 1, note: "Copying logins" }),
      feature("b-f", "Shared browsers: own tab per task", [], { tasksDone: 0, tasksTotal: 0, doing: "Reading the plan", working: false, mood: "idle" }),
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
    columns: [{ id: "backlog", count: 12 }, { id: "planning", count: 2 }],
    backlog: { count: 12, items: Array.from({ length: 10 }, (_, i) => ({ id: `bn${i}`, title: ["Point at a web page part to fix it", "DeepSeek as another AI: through Pi or DeepSeek Harness (dsh)", "Sounds when a feature lands", "Dark mode for the menu bar app", "Export a ticket as a PDF", "Phone: swipe a card to Done", "Shorter run summaries", "Weekly backup of the board folder to iCloud", "Search finds words inside attachments", "Group tags by colour"][i] })) },
    needsYou: { count: 4, items: [
      { id: "b-b", title: "Alerts: open and resume the waiting task; Got it becomes Stop reminders", why: "Ready for review" },
      { id: "c1", title: "Connections: one list for every AI", why: "Questions for you" },
      { id: "so2", title: "Why does the phone search jump?", why: "Questions for you" },
      { id: "x9", title: "Sign in to X again in the Kanban browser", why: "Sign-in needed" },
    ] },
    review: { count: 2, items: [{ id: "b-b", title: "Alerts: open and resume the waiting task; Got it becomes Stop reminders" }, { id: "rv2", title: "Look tickets show on every board" }] },
    done: { count: 1464, recent: [{ id: "d1", title: "Office tables keep one size", feature: true }, { id: "d2", title: "Shipping moment", feature: true }, { id: "d3", title: "Delete a look you made from the Looks list, with Undo", feature: false }, { id: "d4", title: "The Board / Office switch keeps its words in a full header", feature: false }, { id: "d5", title: "Alert bell opens a small popover", feature: false },
      { id: "d6", title: "Looks: a Board / look switch", feature: true }, { id: "d7", title: "Kit 5: page through Done", feature: false }, { id: "d8", title: "Phone search shows after a look falls back", feature: false }, { id: "d9", title: "Ask before a look that isn't built in runs", feature: false }, { id: "d10", title: "Weekly backup of the board folder", feature: false }] },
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

/** A fake clock for the look, from the address's `#now=` (set before the page's own script runs). */
const FAKE_CLOCK = `(() => {
  const m = /now=([^&]+)/.exec(location.hash); if (!m) return;
  const Real = Date; let off = Real.parse(decodeURIComponent(m[1])) - Real.now();
  window.__setNow = (iso) => { off = Real.parse(iso) - Real.now(); };
  function D(...a) { if (!new.target) return new Real(Real.now() + off).toString(); return a.length ? new Real(...a) : new Real(Real.now() + off); }
  D.prototype = Real.prototype; D.now = () => Real.now() + off; D.parse = Real.parse; D.UTC = Real.UTC;
  window.Date = D;
})()`;

type Box = { x: number; y: number; w: number; h: number };
type Measure = {
  tables: Record<string, Box>; seatRows: Record<string, number>; seatWidths: Record<string, number[]>; seats: Box[];
  wall: Box; floor: Box; shelf: Box; side: Box | null; cork: Box | null; drops: Box | null; handle: Box | null; scrollW: number; smallText: string[];
};

const MEASURE = `(() => {
  const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) }; };
  const tables = {}, seatRows = {}, seatWidths = {};
  for (const z of document.querySelectorAll(".pods > .pod[data-table]")) {
    tables[z.dataset.table] = box(z);
    const seats = [...z.querySelectorAll(".crew > .seat")].map(box);
    seatRows[z.dataset.table] = new Set(seats.map((f) => f.y)).size;
    seatWidths[z.dataset.table] = [...new Set(seats.map((f) => f.w))];
  }
  // Every text the scene draws, at its own size: none under 12px.
  const smallText = [];
  const walk = document.createTreeWalker(document.getElementById("stage"), NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!n.textContent.trim() || !n.parentElement.getClientRects().length) continue;
    const px = parseFloat(getComputedStyle(n.parentElement).fontSize);
    if (px < 12) smallText.push(px + "px: " + n.textContent.trim().slice(0, 30));
  }
  const q = (s) => document.querySelector(s);
  return {
    tables, seatRows, seatWidths, seats: [...document.querySelectorAll(".crew .seat")].map(box),
    wall: box(q(".wall")), floor: box(q(".floor")), shelf: box(q(".shelf")), side: box(q(".side")), cork: box(q(".side .cork")), drops: box(q(".drops")),
    handle: box(q(".handle")), scrollW: document.documentElement.scrollWidth, smallText,
  };
})()`;

let chrome: Chrome | null = null;
let page: Page | null = null;
let dir = "";
let loads = 0;

beforeAll(async () => {
  if (!chromeBin) return;
  dir = mkdtempSync(join(tmpdir(), "office-layout-"));
  chrome = await launchChrome(chromeBin, join(dir, "profile"));
  page = await Page.open(chrome);
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: FAKE_CLOCK });
  // The look talks to its parent; loaded on its own, its parent is its own window, so a postMessage from the page
  // itself is "the board", and what the look asks the board for comes back to the page (kept in window.asks).
  writeFileSync(join(dir, "office.html"), readFileSync(PAGE, "utf8"));
}, 30_000);

afterAll(() => {
  page?.close();
  chrome?.proc.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const frames = () => page!.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
async function shot(name: string, width: number, height: number, full = true) {
  if (!SHOTS) return;
  const p = page!;
  // Device scale 1, as the board draws the look's frame.
  await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 720 });
  await frames();
  await p.screenshot(join(SHOTS, `office-${name}-${width}.png`));
  if (full) {
    await p.send("Emulation.setDeviceMetricsOverride", { width, height: Math.max(height, await p.eval<number>("document.documentElement.scrollHeight")), deviceScaleFactor: 1, mobile: width < 720 });
    await frames();
    await p.screenshot(join(SHOTS, `office-${name}-${width}-full.png`));
  }
  await p.size(width, height, width < 720);
  await frames();
}

/** Load the look at a size and time and send it a snapshot; `name` saves a screenshot when OFFICE_SHOTS is set. */
async function show(width: number, height: number, snap: object, name: string, now = ""): Promise<Measure> {
  const p = page!;
  const mode = (snap as { theme: { mode: Mode } }).theme.mode;
  const at = now || clockFor(mode);
  await p.size(width, height, width < 720);
  await p.goto(`file://${join(dir, "office.html")}?load=${++loads}#now=${at}`);
  await p.waitFor(`document.readyState === 'complete' && document.getElementById('stage') && location.search === '?load=${loads}'`);
  await p.eval(`window.asks = []; addEventListener("message", (e) => { if (e.data && ["open", "new", "move", "drag", "page"].includes(e.data.type)) asks.push(e.data); });
    postMessage(${JSON.stringify(PICTURES)}, "*"); postMessage(${JSON.stringify(snap)}, "*")`);
  await p.waitFor("!document.getElementById('stage').hidden && document.querySelector('.room')");
  // Two frames, so the pictures' redraw and the fonts are in.
  await frames();
  await shot(name, width, height);
  expect(p.takeErrors()).toEqual([]);
  return p.eval<Measure>(MEASURE);
}

const SIZES: [number, number][] = [[360, 780], [390, 844], [1280, 800], [1440, 900]];
const widths = (bs: Box[]) => [...new Set(bs.map((b) => b.w))];
const heights = (bs: Box[]) => [...new Set(bs.map((b) => b.h))];
const text = (sel: string) => page!.eval<string>(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent`);
const count = (sel: string) => page!.eval<number>(`document.querySelectorAll(${JSON.stringify(sel)}).length`);
const has = (sel: string) => page!.eval<boolean>(`!!document.querySelector(${JSON.stringify(sel)})`);

/** What holds at every size, for every board. */
function sound(m: Measure, w: number) {
  const phone = w < 720;
  // Every table (features, single tickets, a free one) has the same height, about 200px, and one row of seats.
  const hs = heights(Object.values(m.tables));
  expect(hs).toHaveLength(1);
  expect(hs[0]).toBeGreaterThanOrEqual(190);
  expect(hs[0]).toBeLessThanOrEqual(215);
  for (const rows of Object.values(m.seatRows)) expect(rows).toBeLessThanOrEqual(1);
  // A seat's width never follows its words: seats at a table share one width, at most 76px (72 on a phone).
  for (const ws of Object.values(m.seatWidths)) expect(ws.length).toBeLessThanOrEqual(1);
  expect(heights(m.seats).length).toBeLessThanOrEqual(1);
  for (const s of m.seats) expect(s.w).toBeLessThanOrEqual(phone ? 72 : 76);
  // The wall comes first (128px, 112 on a phone, plus its trim), the floor under it, the shelf under the floor.
  expect(m.wall.y).toBe(0);
  expect(m.wall.h).toBe(phone ? 112 : 128);
  expect(m.floor.y).toBeGreaterThanOrEqual(m.wall.y + m.wall.h);
  expect(m.shelf.y).toBeGreaterThanOrEqual(m.floor.y + m.floor.h - 1);
  if (phone) {
    // Next up is a drawer: only its handle shows, at the bottom of the screen.
    expect(m.side).toBeNull();
    expect(m.handle).not.toBeNull();
  } else {
    // Next up is the 288px right wall beside the floor.
    expect(m.side!.x).toBeGreaterThanOrEqual(m.floor.x + m.floor.w - 1);
    expect(m.side!.w).toBe(288);
    expect(m.handle).toBeNull();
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
          expect(Object.keys(m.tables)).toEqual(["f-a", "f-b", "f-c", "f-d", "solo-1"]);
          expect(m.seats).toHaveLength(10);
        }
        // The words changed everywhere (titles, lines, questions, Review, who waits); nothing moved.
        expect(busy.tables).toEqual(quiet.tables);
        expect(busy.seats).toEqual(quiet.seats);
        expect([busy.wall, busy.floor, busy.side, busy.cork, busy.drops]).toEqual([quiet.wall, quiet.floor, quiet.side, quiet.cork, quiet.drops]);
      }, 30_000);

      test(`${w}x${h} ${mode}: a busy day and an empty board`, async () => {
        const busy = await show(w, h, busyBoard(mode), `busy-${mode}`);
        sound(busy, w);
        // Six features and one table of single tickets (two at work, one queued).
        expect(Object.keys(busy.tables)).toEqual(["b-a", "b-b", "b-c", "b-d", "b-e", "b-f", "solo-1"]);
        const xs = new Set(Object.values(busy.tables).map((b) => b.x));
        expect(xs.size).toBe(w < 720 ? 1 : w >= 1440 ? 3 : 2);
        // What waits on you: a lamp and one chip on each waiting table, nothing else.
        expect(await count(".pendant")).toBe(3);
        expect(await text('[data-table="b-b"] .chip')).toBe("Ready to check");
        expect(await text('[data-table="b-c"] .chip')).toBe("Has a question");
        expect(await text('[data-table="solo-1"] .chip')).toBe("Has a question");
        expect(await has('[data-table="b-a"] .chip')).toBe(false);
        // The fox of the first ticket that waits on you stands up; no "Done, your turn", no coins.
        expect(await page!.eval<string[]>("[...document.querySelectorAll('.seat.up')].map((s) => s.dataset.id)")).toEqual(["b-b"]);
        expect(await page!.eval<boolean>("!document.body.textContent.includes('your turn') && !document.querySelector('.coin')")).toBe(true);
        // Status by light: working laptops glow, the asking one glows warm.
        expect(await count('[data-table="b-a"] .lap.on')).toBe(3);
        expect(await count('[data-table="b-c"] .lap.ask')).toBe(1);
        // Bubbles say what a task is for; the live step is in its hover title; "At it N min" while it runs.
        expect(await page!.eval<string[]>("[...document.querySelectorAll('[data-table=\"b-a\"] .seat .bubble')].map((b) => b.textContent)"))
          .toEqual(["Leading the crew", "Build the new look from the study mockup", "Study the Office look", "Fix the header switch so Board and Office never shrink"]);
        expect(await page!.eval<string>("document.querySelector('.seat[data-id=\"a1\"]').title")).toContain("Now: Running bun test");
        expect(await text('.seat[data-id="a1"] .atit')).toBe("At it 23 min");
        expect(await page!.eval<string>("document.querySelector('.seat[data-id=\"a1\"]').getAttribute('aria-label')")).toContain("At it 23 min");
        expect(await text('[data-id="more-b-a"]')).toBe("+4 more");
        // Single tickets sit at a table; the queued one waits with a dashed bubble.
        expect(await text('[data-table="solo-1"] h3')).toBe("Single tickets");
        expect(await text('[data-table="solo-1"] small')).toBe("2 at work · 1 queued");
        expect(await has('.seat.queued[data-id="so3"]')).toBe(true);
        // The shelf: every book the board sent, with how many shipped in all.
        expect(await count(".books .book")).toBe(10);
        expect(await text("#shelf-count")).toBe("Newest 10 · 1,464 in all");
        expect(await page!.eval<boolean>("document.body.textContent.includes('in Done on the Board')")).toBe(false);
        expect(await has("#shelf-newer[aria-disabled]")).toBe(true);
        expect(await has("#shelf-older:not([aria-disabled])")).toBe(true);
        // No Inbox in this look.
        expect(await page!.eval<boolean>("/inbox/i.test(document.body.textContent)")).toBe(false);
        if (w >= 720) {
          // Next up shows every note the board sent (10), then "+2 more on the Board" as plain words.
          expect(await count(".side .note")).toBe(10);
          expect(await page!.eval<string>("document.querySelector('.side .more-on').tagName + ': ' + document.querySelector('.side .more-on').textContent")).toBe("P: +2 more on the Board");
          expect(await page!.eval<string[]>("[...document.querySelectorAll('.drop b')].map((b) => b.textContent)")).toEqual(["Start now", "Plan first"]);
          expect(await text(".drop.plan .planners > span")).toBe("2 planning");
          // + New ticket comes first on the cork board.
          expect(await page!.eval<string>("document.querySelector('.side .cork button').id")).toBe("new-ticket");
        } else {
          expect(await page!.eval<string>("document.getElementById('drawer-open').textContent")).toBe("Next up12");
          expect(await has("#drawer")).toBe(false);
        }

        const empty = await show(w, h, emptyBoard(mode), `empty-${mode}`);
        sound(empty, w);
        expect(Object.keys(empty.tables)).toEqual(["free"]);
        expect(await text('[data-table="free"] h3')).toBe("Free table");
        expect(await text('[data-table="free"] .crew')).toContain("Start a note from Next up");
        expect(await text(".shelf .empty")).toContain("Nothing shipped yet");
        if (w >= 720) expect(await text(".side .none")).toBe("Nothing in Backlog. New notes land here.");
      }, 30_000);
    }
  }

  test("375x812, phone sideways (844x390) and 1280x800 at night: the room fits", async () => {
    const small = await show(375, 812, busyBoard("light"), "busy-light");
    sound(small, 375);
    const side = await show(844, 390, busyBoard("dark"), "busy-landscape-dark");
    sound(side, 844);
    // A short window keeps at least two notes of Next up in view, and Start now and Plan first under them.
    expect(side.cork!.h).toBeGreaterThanOrEqual(150);
    expect(side.drops!.y + side.drops!.h).toBeLessThanOrEqual(390);
    sound(await show(1280, 800, busyBoard("dark"), "busy-night-dark", "2026-12-15T23:40:00"), 1280);
  }, 30_000);
});

describe.skipIf(!chromeBin)("Office clock", () => {
  test("a live clock with the time under it, a calendar, and the light from the local time", async () => {
    const p = page!;
    await show(1280, 800, busyBoard("light"), "clock-night", "2026-12-15T23:10:00");
    expect(await text("#clockwords")).toBe("23:10");
    expect(await p.eval<string>("document.getElementById('clock').getAttribute('aria-label')")).toBe("Time 23:10");
    expect(await text("#cal-d")).toBe("Tue");
    expect(await text("#cal-n")).toBe("15");
    // Night: the stars are out, desk lamps on, the idle foxes doze (the working ones don't).
    expect(await p.eval<number>("+getComputedStyle(document.documentElement).getPropertyValue('--night')")).toBeGreaterThan(0.9);
    expect(await p.eval<number>("+getComputedStyle(document.documentElement).getPropertyValue('--lamp')")).toBe(1);
    expect(await has('.seat.sleepy[data-id="a3"]')).toBe(true);
    expect(await has('.seat.sleepy[data-id="a1"]')).toBe(false);
    // The minute moves on: the page shows it when it is shown again (the timer waits while the page is hidden).
    await p.eval(`__setNow("2026-12-16T10:05:00"); document.dispatchEvent(new Event("visibilitychange"))`);
    expect(await text("#clockwords")).toBe("10:05");
    expect(await text("#cal-n")).toBe("16");
    expect(await p.eval<number>("+getComputedStyle(document.documentElement).getPropertyValue('--day')")).toBe(1);
    expect(await has(".seat.sleepy")).toBe(false);
    // The wall is kept across snapshots: a new board leaves the clock as it was.
    await p.eval(`postMessage(${JSON.stringify(busyBoard("light"))}, "*")`);
    expect(await text("#clockwords")).toBe("10:05");
    expect(await p.eval<boolean>("document.querySelector('.sun').hidden === false && document.querySelector('.moon').hidden === true")).toBe(true);
  }, 30_000);

  test("reduced motion: nothing moves, and the room keeps its shape", async () => {
    const p = page!;
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    try {
      const m = await show(1280, 800, busyBoard("light"), "reduced-motion");
      sound(m, 1280);
      expect(await p.eval<number>("document.getAnimations().filter((a) => a.playState === 'running').length")).toBe(0);
    } finally {
      await p.send("Emulation.setEmulatedMedia", { features: [] });
    }
  }, 30_000);

  test("a frame that starts narrow (or hidden) and then widens draws the computer's room", async () => {
    const p = page!;
    // As when the look starts in a frame that isn't laid out yet: drawn at no width, then given the board's width.
    await p.send("Emulation.setDeviceMetricsOverride", { width: 1, height: 800, deviceScaleFactor: 1, mobile: false });
    await p.goto(`file://${join(dir, "office.html")}?load=${++loads}#now=${clockFor("light")}`);
    await p.waitFor(`document.readyState === 'complete' && location.search === '?load=${loads}'`);
    await p.eval(`postMessage(${JSON.stringify(PICTURES)}, "*"); postMessage(${JSON.stringify(busyBoard("light"))}, "*")`);
    await p.waitFor("document.querySelector('.room')");
    expect(await has(".handle")).toBe(true);
    await p.size(1280, 800, false);
    await p.waitFor("document.querySelector('.side')", 1000);
    expect(await has(".side")).toBe(true);
    expect(await has(".handle")).toBe(false);
  }, 30_000);

  test("the look never opens the Inbox", () => {
    const html = readFileSync(PAGE, "utf8");
    expect(html).not.toMatch(/open\(\s*["']inbox["']/);
    expect(html).not.toMatch(/what:\s*["']inbox["']/);
  });
});

describe.skipIf(!chromeBin)("Office actions ask the board as before", () => {
  const asks = () => page!.eval<any[]>("window.asks.splice(0)");
  const el = (sel: string) => page!.rect(`document.querySelector(${JSON.stringify(sel)})`);
  /** Wait for what the look asked to arrive (a message comes a moment after the tap), or a short while for none. */
  const settle = async (type = "", ms = 400) => { await page!.waitFor(`window.asks.some((m) => ${JSON.stringify(type)} === "" ? m.type !== "drag" : m.type === ${JSON.stringify(type)})`, ms); await Bun.sleep(30); };
  /** How long `settle` waits for a message that must come. */
  const ASKED = 10_000;
  const mouse = (type: string, x: number, y: number) => page!.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });

  test("desktop: open, New ticket, more, books, planners, Start, drag to start, plan and reorder, Alt+arrows, the moved answer", async () => {
    const p = page!;
    await show(1280, 800, busyBoard("light"), "actions");
    await asks();
    const tapOn = async (sel: string) => { const r = await el(sel); expect(r).not.toBeNull(); await p.click(r!); await settle(); return asks(); };
    expect(await tapOn('.seat[data-id="a1"]')).toEqual([{ type: "open", what: "chat", id: "a1" }]);
    expect(await tapOn('.seat[data-id="b-a"]')).toEqual([{ type: "open", what: "chat", id: "b-a" }]);
    expect(await tapOn('[data-id="table-b-a"]')).toEqual([{ type: "open", what: "chat", id: "b-a" }]);
    expect(await tapOn('[data-id="more-b-a"]')).toEqual([{ type: "open", what: "chat", id: "b-a" }]);
    expect(await tapOn("#new-ticket")).toEqual([{ type: "new" }]);
    expect(await tapOn('.seat[data-id="so1"]')).toEqual([{ type: "open", what: "ticket", id: "so1" }]);
    expect(await tapOn('[data-id="done-d3"]')).toEqual([{ type: "open", what: "ticket", id: "d3" }]);
    expect(await tapOn('[data-id="plan-b-p"]')).toEqual([{ type: "open", what: "chat", id: "b-p" }]);
    expect(await tapOn('[data-id="plan-so4"]')).toEqual([{ type: "open", what: "ticket", id: "so4" }]);
    expect(await tapOn('[data-id="note-bn1"]')).toEqual([{ type: "drag" }, { type: "open", what: "ticket", id: "bn1" }]);
    await p.eval("scrollTo(0, 0)");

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

    // While a note is dragged it lifts, a line shows where it lands, the spots fill and the one under it gets a ring.
    const a = (await el('[data-id="note-bn2"]'))!, start = (await el(".drop.start"))!, n4 = (await el('[data-note="bn4"]'))!;
    await mouse("mouseMoved", a.x, a.y);
    await mouse("mousePressed", a.x, a.y);
    for (let i = 1; i <= 6; i++) { await mouse("mouseMoved", a.x, a.y + ((n4.y - n4.h / 2 + 4 - a.y) * i) / 6); await Bun.sleep(20); }
    expect(await has(".note.lifted")).toBe(true);
    expect(await has('.note.ghosted[data-note="bn2"]')).toBe(true);
    expect(await has('.note.above[data-note="bn4"]')).toBe(true);
    expect(await p.eval<boolean>("document.body.classList.contains('dragging')")).toBe(true);
    await shot("drag-list-light", 1280, 800, false);
    for (let i = 1; i <= 6; i++) { await mouse("mouseMoved", a.x + ((start.x - a.x) * i) / 6, n4.y + ((start.y - n4.y) * i) / 6); await Bun.sleep(20); }
    expect(await has(".drop.start.over")).toBe(true);
    await shot("drag-start-light", 1280, 800, false);
    await mouse("mouseReleased", start.x, start.y);
    await settle("move");
    expect((await asks()).filter((m) => m.type === "move")).toEqual([{ type: "move", id: "bn2", to: "ready", before: null }]);
    expect(await has(".note.lifted, .over, .above, .below")).toBe(false);

    // Drags: onto Plan first, and along the list.
    const dragTo = async (from: string, to: string, dy = 0) => {
      const b = await el(to), a = await el(from);
      await p.drag(a!, { x: b!.x, y: b!.y + dy });
      await settle("move");
      return (await asks()).filter((m) => m.type === "move");
    };
    expect(await dragTo('[data-id="note-bn3"]', ".drop.plan")).toEqual([{ type: "move", id: "bn3", to: "planning", before: null }]);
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
    // Down from the second-last note the board sent (it has more): the last one moves up above it instead.
    await p.eval(`document.querySelector('[data-id="note-bn8"]').focus()`);
    await p.key("ArrowDown", 1);
    await settle("move");
    expect((await asks()).filter((m) => m.type === "move")).toEqual([{ type: "move", id: "bn9", to: "backlog", before: "bn8" }]);
    // A new snapshot keeps focus on the same note.
    await p.eval(`postMessage(${JSON.stringify(busyBoard("light"))}, "*")`);
    expect(await p.eval<string>("document.activeElement.dataset.id")).toBe("note-bn8");
  }, 30_000);

  test("desktop, short window: the notes scroll inside the cork board, and a drag near its edge scrolls it", async () => {
    const p = page!;
    await show(1280, 560, busyBoard("light"), "short");
    await asks();
    const list = await p.eval<{ sh: number; ch: number; top: number; bottom: number }>("(() => { const l = document.querySelector('.side .notes'); const r = l.getBoundingClientRect(); return { sh: l.scrollHeight, ch: l.clientHeight, top: r.top, bottom: r.bottom }; })()");
    expect(list.sh).toBeGreaterThan(list.ch);
    // The page itself stays put: the right wall holds still while the list scrolls.
    expect(await p.eval<number>("document.querySelector('.side').getBoundingClientRect().height")).toBe(560);
    const a = (await el('[data-id="note-bn0"]'))!;
    await mouse("mouseMoved", a.x, a.y);
    await mouse("mousePressed", a.x, a.y);
    for (let i = 1; i <= 6; i++) { await mouse("mouseMoved", a.x, a.y + ((list.bottom - 10 - a.y) * i) / 6); await Bun.sleep(20); }
    await p.waitFor("document.querySelector('.side .notes').scrollTop > 40", 2000);
    expect(await p.eval<number>("document.querySelector('.side .notes').scrollTop")).toBeGreaterThan(40);
    await p.key("Escape");
    await mouse("mouseReleased", a.x, list.bottom - 10);
    await Bun.sleep(50);
    expect((await asks()).filter((m) => m.type === "move")).toEqual([]);
  }, 30_000);

  test("phone: the drawer, its ⋯ menu, a finger's hold to reorder, and a swipe still scrolls", async () => {
    const p = page!;
    await show(390, 844, busyBoard("light"), "actions-phone");
    await asks();
    const touch = (type: string, x?: number, y?: number) => p.send("Input.dispatchTouchEvent", { type, touchPoints: x == null ? [] : [{ x, y }] });
    // Finger down and up go out together: a pause between them in this test would grow on a busy machine, and past the
    // page's HOLD_MS the press is a hold, which rightly opens nothing.
    const tap = async (sel: string, ms?: number) => { const r = await el(sel); expect(r).not.toBeNull(); await Promise.all([touch("touchStart", r!.x, r!.y), touch("touchEnd")]); await settle("", ms); return (await asks()).filter((m) => m.type !== "drag"); };
    // A tap that must ask the board something: still one tap, but its message gets the time a busy machine needs. A tap
    // that asks nothing comes back empty and fails.
    const tapAsks = (sel: string) => tap(sel, ASKED);
    expect(await tapAsks('.seat[data-id="a2"]')).toEqual([{ type: "open", what: "chat", id: "a2" }]);
    expect(await tapAsks("#new-ticket")).toEqual([{ type: "new" }]);
    // The last table and the shelf scroll clear of the handle.
    await p.eval("scrollTo(0, document.documentElement.scrollHeight)");
    await frames();
    expect(await p.eval<boolean>("document.querySelector('.shelf .plank').getBoundingClientRect().bottom <= document.querySelector('.handle').getBoundingClientRect().top")).toBe(true);
    await p.eval("scrollTo(0, 0)");

    // The drawer: closed by default, the handle opens it; every note has Start and ⋯.
    expect(await has("#drawer")).toBe(false);
    await tap("#drawer-open");
    expect(await has("#drawer")).toBe(true);
    expect(await count("#drawer .note")).toBe(10);
    expect(await count("#drawer .note .go")).toBe(10);
    expect(await count("#drawer .note .dots")).toBe(10);
    expect(await p.eval<string>("document.activeElement.id")).toBe("drawer-close");
    // Tab stays inside the open drawer.
    await p.key("Tab", 8);
    expect(await p.eval<boolean>("document.getElementById('drawer').contains(document.activeElement)")).toBe(true);
    await p.eval("document.getElementById('drawer-close').focus()");
    expect(await text("#drawer .more-on")).toBe("+2 more on the Board");
    await shot("drawer-light", 390, 844, false);
    // ⋯ opens the note's menu: Start now, Plan first, Move up, Move down.
    await tap('[data-id="dots-bn0"]');
    expect(await page!.eval<string[]>("[...document.querySelectorAll('.menu button')].map((b) => b.textContent + (b.getAttribute('aria-disabled') ? ' (off)' : ''))"))
      .toEqual(["Start now", "Plan first", "Move up (off)", "Move down"]);
    expect(await p.eval<string>("document.activeElement.dataset.id")).toBe("menu-start-bn0");
    await shot("drawer-menu-light", 390, 844, false);
    expect(await tapAsks('[data-id="menu-down-bn0"]')).toEqual([{ type: "move", id: "bn0", to: "backlog", before: "bn2" }]);
    expect(await has(".menu")).toBe(false);
    await tap('[data-id="dots-bn3"]');
    expect(await tapAsks('[data-id="menu-plan-bn3"]')).toEqual([{ type: "move", id: "bn3", to: "planning", before: null }]);
    await tap('[data-id="dots-bn4"]');
    expect(await tapAsks('[data-id="menu-up-bn4"]')).toEqual([{ type: "move", id: "bn4", to: "backlog", before: "bn3" }]);
    await tap('[data-id="dots-bn5"]');
    expect(await tapAsks('[data-id="menu-start-bn5"]')).toEqual([{ type: "move", id: "bn5", to: "ready", before: null }]);
    // Escape closes a menu, then the drawer.
    await tap('[data-id="dots-bn6"]');
    await p.key("Escape");
    expect(await has(".menu")).toBe(false);
    expect(await p.eval<string>("document.activeElement.dataset.id")).toBe("dots-bn6");
    expect(await tapAsks('[data-id="go-bn7"]')).toEqual([{ type: "move", id: "bn7", to: "ready", before: null }]);

    // A finger holds a note to pick it up and drops it higher in the list.
    const hold = async (from: string, to: string, ms: number) => {
      const b = await el(to); // scrolls the target into view first
      const a = await el(from);
      // A swipe's finger moves at once: its first move goes out with the press, so a busy machine can't make it a hold.
      const down = touch("touchStart", a!.x, a!.y);
      if (ms) { await down; await Bun.sleep(ms); }
      for (let i = 1; i <= 10; i++) { await touch("touchMove", a!.x, a!.y + ((b!.y - b!.h / 2 + 4 - a!.y) * i) / 10); await Bun.sleep(20); }
      await touch("touchEnd");
      await settle("move", ms ? ASKED : 400);
      return (await asks()).filter((m) => m.type === "move");
    };
    expect(await hold('[data-id="note-bn6"]', '[data-note="bn2"]', 450)).toEqual([{ type: "move", id: "bn6", to: "backlog", before: "bn2" }]);
    // No hold: a swipe, nothing moves.
    await p.eval(`(() => { const b = document.getElementById("drawer-body"); let up = false; window.swipeRested = false;
      b.addEventListener("touchend", () => { up = true; }); b.addEventListener("scrollend", () => { if (up) window.swipeRested = true; }); })()`);
    expect(await hold('[data-id="note-bn8"]', '[data-note="bn2"]', 0)).toEqual([]);
    // The swipe scrolled the list. A tap while it still glides stops it or lands on another note (as on a phone), so
    // wait for the browser to say the scroll has ended. Where the list stands can't tell: at its end it stops moving
    // some 400 ms before the glide is over.
    expect(await p.waitFor("window.swipeRested")).not.toBeNull();
    expect(await tapAsks('[data-id="note-bn1"]')).toEqual([{ type: "open", what: "ticket", id: "bn1" }]);
    await p.key("Escape");
    expect(await has("#drawer")).toBe(false);
    expect(await p.eval<string>("document.activeElement.id")).toBe("drawer-open");
  }, 30_000);

  test("phone: a note held and let go without moving opens nothing, however late its click comes; the next tap and Enter open it", async () => {
    const p = page!;
    await show(390, 844, busyBoard("light"), "hold-still");
    await p.eval("document.getElementById('drawer-open').click()");
    await p.waitFor("document.querySelector('#drawer .note')");
    const opened = async (ms: number) => { await settle("open", ms); return (await asks()).filter((m) => m.type !== "drag"); };
    const r = (await el('[data-id="note-bn1"]'))!;
    const touch = (type: string, points: object[]) => p.send("Input.dispatchTouchEvent", { type, touchPoints: points });
    // A finger's click is an event of its own, and a busy phone can run the page's timers before it. Real touches do that
    // only now and then, so the hold's events are sent by hand, in that order.
    const holdStill = async () => {
      const send = (type: string) => p.eval(`document.querySelector('[data-id="note-bn1"]').dispatchEvent(new PointerEvent(${JSON.stringify(type)}, { bubbles: true, pointerId: 77, pointerType: "touch", button: 0, clientX: ${r.x}, clientY: ${r.y} }))`);
      await send("pointerdown");
      expect(await p.waitFor("document.body.classList.contains('dragging')")).not.toBeNull();
      await send("pointerup");
      await Bun.sleep(50);
      await p.eval(`document.querySelector('[data-id="note-bn1"]').dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }))`);
    };
    await asks();
    await holdStill();
    expect(await opened(400)).toEqual([]);
    // Only that one click is ignored: the next tap opens the note.
    await Promise.all([touch("touchStart", [{ x: r.x, y: r.y }]), touch("touchEnd", [])]);
    expect(await opened(ASKED)).toEqual([{ type: "open", what: "ticket", id: "bn1" }]);
    // And so does Enter right after a hold.
    await holdStill();
    expect(await opened(400)).toEqual([]);
    await p.eval(`document.querySelector('[data-id="note-bn1"]').focus()`);
    for (const type of ["keyDown", "keyUp"]) await p.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined });
    expect(await opened(ASKED)).toEqual([{ type: "open", what: "ticket", id: "bn1" }]);
  }, 60_000);

  test("phone, dark: the drawer and its menu", async () => {
    await show(390, 844, busyBoard("dark"), "phone-dark");
    await page!.eval("document.getElementById('drawer-open').click()");
    await frames();
    await shot("drawer-dark", 390, 844, false);
    await page!.eval(`document.querySelector('[data-id="dots-bn1"]').click()`);
    await frames();
    await shot("drawer-menu-dark", 390, 844, false);
    expect(await count(".menu button")).toBe(4);
    expect(page!.takeErrors()).toEqual([]);
  }, 30_000);
});

describe.skipIf(!chromeBin)("Office Shipped shelf pages through every shipped ticket", () => {
  const asks = () => page!.eval<any[]>("window.asks.splice(0)");
  const shelfBox = () => page!.eval<{ shelf: number; box: number }>("({ shelf: Math.round(document.querySelector('.shelf').getBoundingClientRect().height), box: Math.round(document.querySelector('.shelfbox').getBoundingClientRect().height) })");
  const books = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `old${from + i}`, title: `Shipped ticket number ${from + i}`, feature: i % 3 === 0 }));
  const answer = (m: object) => page!.eval(`postMessage(${JSON.stringify({ type: "paged", kit: 5, what: "done", ...m })}, "*")`);
  /** Press a shelf button from the keyboard (focus, then Enter, which the page's `key` sends without the text that
   *  presses a button), as a keyboard user would. */
  const press = async (id: string) => { await page!.eval(`document.getElementById(${JSON.stringify(id)}).focus()`); for (const type of ["keyDown", "keyUp"]) await page!.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: type === "keyDown" ? "\r" : undefined }); await page!.waitFor("window.asks.length > 0", 200); await frames(); };
  const focused = () => page!.eval<string>("document.activeElement.id");
  const scrollShelf = () => page!.eval("document.getElementById('shelf').scrollIntoView({ block: 'end' })");
  const shelfShot = async (name: string, w: number, h: number) => { await scrollShelf(); await shot(name, w, h, false); };

  for (const [w, h] of [[390, 844], [1280, 800]] as [number, number][]) {
    for (const mode of ["light", "dark"] as const) {
      test(`${w}x${h} ${mode}: Older and Newer, loading, refused and Try again, one height throughout`, async () => {
        const p = page!;
        await show(w, h, busyBoard(mode), `shelf-first-${mode}`);
        await asks();
        await shelfShot(`shelf-first-${mode}`, w, h);
        const first = await shelfBox();
        expect(await text("#shelf-count")).toBe("Newest 10 · 1,464 in all");
        // Buttons are real buttons with a whole finger's room.
        for (const id of ["shelf-newer", "shelf-older"]) {
          const r = await p.eval<{ tag: string; h: number; w: number }>(`(() => { const b = document.getElementById("${id}").getBoundingClientRect(); return { tag: document.getElementById("${id}").tagName, h: b.height, w: b.width }; })()`);
          expect(r.tag).toBe("BUTTON");
          expect(r.h).toBeGreaterThanOrEqual(44);
          expect(r.w).toBeGreaterThanOrEqual(44);
        }
        // Newer on the first page asks nothing.
        await press("shelf-newer");
        expect(await asks()).toEqual([]);

        // Older asks the board for page 2; while it is out the shelf dims and says so, at the same height.
        await press("shelf-older");
        expect(await asks()).toEqual([{ type: "page", what: "done", page: 2 }]);
        expect(await text(".shelfnote.wait")).toBe("Getting 11 to 20…");
        expect(await has(".books.dim")).toBe(true);
        expect(await has(".shelfbox[aria-busy]")).toBe(true);
        expect(await shelfBox()).toEqual(first);
        expect(await focused()).toBe("shelf-older");
        // A second tap while it is out asks nothing more.
        await press("shelf-older");
        expect(await asks()).toEqual([]);
        await shelfShot(`shelf-loading-${mode}`, w, h);

        await answer({ page: 2, ok: true, why: null, items: books(11, 10), total: 1464, more: true });
        await p.waitFor("document.getElementById('shelf-count').textContent === '11 to 20 of 1,464'");
        expect(await count(".books .book")).toBe(10);
        expect(await has(".shelfnote")).toBe(false);
        expect(await shelfBox()).toEqual(first);
        expect(await focused()).toBe("shelf-older");
        expect(await p.eval<string>("document.getElementById('said').textContent")).toBe("11 to 20 of 1,464");
        await shelfShot(`shelf-older-${mode}`, w, h);
        // A book on an older page opens its ticket with one tap.
        const r = await p.rect(`document.querySelector('[data-id="done-old13"]')`);
        await p.click(r!);
        await p.waitFor("window.asks.length > 0", 400);
        expect(await asks()).toEqual([{ type: "open", what: "ticket", id: "old13" }]);
        // A new snapshot keeps the page on show.
        await p.eval(`postMessage(${JSON.stringify(busyBoard(mode))}, "*")`);
        await frames();
        expect(await text("#shelf-count")).toBe("11 to 20 of 1,464");

        // The board refuses page 3: say so plainly, with Try again; the shelf keeps its height.
        await press("shelf-older");
        expect(await asks()).toEqual([{ type: "page", what: "done", page: 3 }]);
        await answer({ page: 3, ok: false, why: "Only looks that ship with ckanban can page through Done.", items: [], total: 0, more: false });
        await p.waitFor("!!document.querySelector('.shelfnote.fail')");
        expect(await text(".shelfnote.fail p")).toBe("Couldn't get these books. Only looks that ship with ckanban can page through Done.");
        expect(await text("#shelf-count")).toBe("11 to 20 of 1,464");
        expect(await shelfBox()).toEqual(first);
        expect(await focused()).toBe("shelf-older");
        await shelfShot(`shelf-refused-${mode}`, w, h);
        // Try again asks for the same page; the last page has 4 books and no Older; still one height.
        await press("shelf-retry");
        expect(await asks()).toEqual([{ type: "page", what: "done", page: 3 }]);
        expect(await focused()).toBe("shelf-older");
        await answer({ page: 3, ok: true, why: null, items: books(21, 4), total: 24, more: false });
        await p.waitFor("document.getElementById('shelf-count').textContent === '21 to 24 of 24'");
        expect(await has("#shelf-older[aria-disabled]")).toBe(true);
        expect(await shelfBox()).toEqual(first);
        await press("shelf-older");
        expect(await asks()).toEqual([]);

        // Newer goes back a page (asked again: Done may have changed), then to the newest with no ask.
        await press("shelf-newer");
        expect(await asks()).toEqual([{ type: "page", what: "done", page: 2 }]);
        await answer({ page: 2, ok: true, why: null, items: books(11, 10), total: 1464, more: true });
        await p.waitFor("document.getElementById('shelf-count').textContent === '11 to 20 of 1,464'");
        expect(await focused()).toBe("shelf-newer");
        await press("shelf-newer");
        expect(await asks()).toEqual([]);
        expect(await text("#shelf-count")).toBe("Newest 10 · 1,464 in all");
        expect(await focused()).toBe("shelf-newer");
        expect(await shelfBox()).toEqual(first);

        // No answer at all: after a while it says so, with Try again.
        await press("shelf-older");
        expect(await asks()).toEqual([{ type: "page", what: "done", page: 2 }]);
        await p.waitFor("!!document.querySelector('.shelfnote.fail')", 10_000);
        expect(await text(".shelfnote.fail p")).toBe("Couldn't get these books. The board didn't answer.");
        expect(await shelfBox()).toEqual(first);
        // An answer that comes too late is ignored.
        await answer({ page: 2, ok: true, why: null, items: books(11, 10), total: 1464, more: true });
        await frames();
        expect(await text("#shelf-count")).toBe("Newest 10 · 1,464 in all");
        const m = await p.eval<Measure>(MEASURE);
        expect(m.scrollW).toBeLessThanOrEqual(w);
        expect(m.smallText).toEqual([]);
        expect(p.takeErrors()).toEqual([]);
      }, 30_000);
    }
  }

  test("a board with fewer than 10 shipped shows no Newer or Older", async () => {
    await show(1280, 800, snapshot("light", "quiet"), "shelf-few");
    expect(await text("#shelf-count")).toBe("Newest 1 · 12 in all");
    expect(await has("#shelf-older")).toBe(true);
    const few = { ...snapshot("light", "quiet"), done: { count: 1, recent: [{ id: "d1", title: "Only one" }] } };
    await page!.eval(`postMessage(${JSON.stringify(few)}, "*")`);
    await frames();
    expect(await has(".pager")).toBe(false);
    expect(await text("#shelf-count")).toBe("Newest 1 · 1 in all");
  }, 30_000);
});

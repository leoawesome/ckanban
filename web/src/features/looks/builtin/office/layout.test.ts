// The Office scene holds still while the board updates: a table's size never follows its foxes' words, a bubble that
// comes or goes, or how many of its seats are taken. Layout needs a real browser engine (happy-dom has none), so this
// loads the look in headless Chrome (scripts/speedcheck/cdp.ts) with a fake kit snapshot and measures it.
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
  const css = readFileSync(join(import.meta.dir, "../../../../app/styles.css"), "utf8");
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

function task(id: string, role: string, doing: string | null) {
  return { id, title: `Task ${id}`, role, state: "working", account: "B", mood: "working", doing, needsYou: false };
}

/** Four tables: only the lead; the lead and one task; the lead, three tasks and "+N more"; a lead with its own line.
 *  "busy" changes every fox's words (long lines where there were none, none where there were lines). */
function snapshot(mode: "light" | "dark", words: Words) {
  const q = words === "quiet";
  const feature = (id: string, title: string, doing: string | null, tasks: ReturnType<typeof task>[], extra = {}) => ({
    id, title, column: "in_progress", working: true, account: "A", mood: "working", doing, needsYou: false,
    tasks, tasksMore: 0, tasksTotal: tasks.length, tasksDone: 0, step: q ? null : "Build the thing", note: null, ...extra,
  });
  return {
    type: "board", kit: 4,
    theme: { mode, colors: themeColors(mode), font: "" },
    features: [
      feature("f-a", "Only the lead", q ? null : LONG, []),
      feature("f-b", q ? "Lead and one task" : "Lead and one task, with a much longer title that wraps", null, [task("b1", "fix", q ? LONG : null)]),
      feature("f-c", "Lead, three tasks and more", q ? null : "Planning", [task("c1", "build", q ? "Short" : LONG), task("c2", "test", q ? null : LONG), task("c3", "review", q ? null : LONG), task("c4", "build", null)], { tasksMore: 2 }),
      feature("f-d", "A lead with its own line", q ? LONG : null, []),
      { ...feature("f-p", "A feature in planning", q ? null : LONG, []), column: "planning" },
    ],
    featuresMore: 0,
    solo: {
      count: 3, counts: { planning: 1, queued: 1, in_progress: 1 },
      items: [
        { id: "s1", title: q ? "Short" : "A single ticket with a long title on its sign", place: "in_progress", state: "working", mood: "working", doing: q ? null : LONG, needsYou: false, account: "A" },
        { id: "s2", title: "Queued ticket", place: "queued", state: "waiting", mood: "idle", doing: null, needsYou: false, account: null },
        { id: "s3", title: q ? "Plan" : "A single ticket being planned, long", place: "planning", state: "working", mood: "working", doing: q ? LONG : null, needsYou: !q, account: "B" },
      ],
    },
    columns: [{ id: "backlog", count: 2 }],
    backlog: { count: 2, items: [{ id: "n1", title: "A note on the shelf" }, { id: "n2", title: "Another note" }] },
    needsYou: { count: 1, items: [{ id: "s3", title: "A single ticket being planned", why: "Needs you" }] },
    review: { count: 1, items: [{ id: "r1", title: "Ready to check" }] },
    done: { count: 12, recent: [] },
    limits: {},
  };
}

const FACE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#e8763a"/></svg>')}`;
const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M5 12h14"/></svg>';
const PICTURES = {
  type: "pictures", kit: 4,
  claude: { name: "Claude", tileColors: null },
  moods: { idle: { flat: FACE, strip: null }, working: { flat: FACE, strip: null } },
  roles: Object.fromEntries(["build", "fix", "test", "explore", "review"].map((r) => [r, { name: { build: "Builder", fix: "Fixer", test: "Tester", explore: "Explorer", review: "Reviewer" }[r], color: "", icon: ICON }])),
};

type Box = { x: number; y: number; w: number; h: number };
type Measure = { tables: Record<string, Box>; foxes: Box[]; deskFoxes: Box[]; planners: Box[]; desks: Box[]; lowerTop: number; stageH: number };

const MEASURE = `(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) }; };
  const tables = {};
  for (const z of document.querySelectorAll(".tables > .zone[data-feature]")) tables[z.dataset.feature] = box(z);
  return {
    tables,
    foxes: [...document.querySelectorAll(".tables .crew .fox")].map(box),
    deskFoxes: [...document.querySelectorAll(".desks .fox")].map(box),
    planners: [...document.querySelectorAll(".planners .fox")].map(box),
    desks: [...document.querySelectorAll(".solo-desk")].map(box),
    lowerTop: box(document.querySelector(".lower")).y,
    stageH: box(document.querySelector(".stage")).h,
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
  // itself is "the board".
  writeFileSync(join(dir, "office.html"), readFileSync(PAGE, "utf8"));
}, 30_000);

afterAll(() => {
  page?.close();
  chrome?.proc.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function draw(width: number, height: number, mode: "light" | "dark", words: Words): Promise<Measure> {
  const p = page!;
  await p.size(width, height, width < 720);
  await p.goto(`file://${join(dir, "office.html")}`);
  await p.waitFor("document.readyState === 'complete' && document.getElementById('stage')");
  await p.eval(`postMessage(${JSON.stringify(PICTURES)}, "*"); postMessage(${JSON.stringify(snapshot(mode, words))}, "*")`);
  await p.waitFor("!document.getElementById('stage').hidden && document.querySelectorAll('.tables .zone[data-feature]').length === 4");
  // Two frames, so the pictures' redraw and the fonts are in.
  await p.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  if (SHOTS) {
    await p.send("Emulation.setDeviceMetricsOverride", { width, height: Math.max(height, await p.eval<number>("document.documentElement.scrollHeight")), deviceScaleFactor: width < 720 ? 2 : 1, mobile: width < 720 });
    await p.screenshot(join(SHOTS, `office-${width}-${mode}-${words}.png`));
  }
  return p.eval<Measure>(MEASURE);
}

const SIZES: [number, number][] = [[360, 780], [390, 844], [1280, 800], [1440, 900]];
const widths = (bs: Box[]) => [...new Set(bs.map((b) => b.w))];
const heights = (bs: Box[]) => [...new Set(bs.map((b) => b.h))];

describe.skipIf(!chromeBin)("Office tables keep one size", () => {
  for (const [w, h] of SIZES) {
    for (const mode of ["light", "dark"] as const) {
      test(`${w}x${h} ${mode}: every table the same height, unchanged when the words change`, async () => {
        const quiet = await draw(w, h, mode, "quiet");
        const busy = await draw(w, h, mode, "busy");
        for (const m of [quiet, busy]) {
          // Every feature table has the same height (on a phone too, where they sit two to a row).
          expect(heights(Object.values(m.tables))).toHaveLength(1);
          // A fox's width never follows its words: every seat at a table is as wide as every other.
          expect(widths(m.foxes)).toHaveLength(1);
          expect(heights(m.foxes)).toHaveLength(1);
          expect(widths(m.planners)).toHaveLength(1);
          expect(widths(m.deskFoxes)).toHaveLength(1);
          expect(heights(m.desks)).toHaveLength(1);
        }
        // The words changed everywhere; nothing moved.
        expect(busy.tables).toEqual(quiet.tables);
        expect(busy.foxes.map((f) => f.w)).toEqual(quiet.foxes.map((f) => f.w));
        expect(busy.desks).toEqual(quiet.desks);
        // In the planning corner a single ticket's fox is taller than a feature's lead (its sign), but neither moves.
        expect(busy.planners).toEqual(quiet.planners);
        expect(busy.lowerTop).toBe(quiet.lowerTop);
      }, 30_000);
    }
  }
});

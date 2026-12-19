// The Board / look switch in a full header keeps its words. A full header (five plan meters, the Restart pill,
// "N need you", the panel icons, New ticket) used to squeeze the switch to about 40px a button ("B…", "O…") while
// the usage strip kept its room. Layout needs a real browser engine (happy-dom has none), so this draws the header's
// markup (copied from the live board, faces cut down to plain boxes) with the app's real styles.css in headless
// Chrome (scripts/speedcheck/cdp.ts) and measures it. Skipped where no Chrome is installed.
// HEADER_SHOTS=<folder> also saves a screenshot of each case there.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launchChrome, Page, type Chrome } from "../../../../scripts/speedcheck/cdp";

const chromeBin = findChrome();
const SHOTS = process.env.HEADER_SHOTS || "";
const CSS = join(import.meta.dir, "../../app/styles.css");

const icon = '<svg width="14" height="14" viewBox="0 0 16 16" class="icon"><rect x="2" y="2" width="12" height="12" rx="2" fill="none" stroke="currentColor"/></svg>';
const meter = (name: string, letter: string, pct: number, on = false) => `<span class="plan-meter-wrap"><button type="button" class="plan-meter ok${on ? " on" : ""}" aria-label="${name} ${pct}%"><span class="plan-face" aria-hidden="true"><svg class="av" width="20" height="20" viewBox="0 0 40 40"><circle cx="20" cy="20" r="20" fill="#e8692a"/></svg>${letter ? `<span class="plan-letter">${letter}</span>` : ""}</span>${pct}%</button><span class="plan-tip" role="tooltip"><b>${name}</b><span>5-hour: ${pct}%, resets 21:00 · in 29m</span></span></span>`;

/** The desktop header as App.tsx draws it on a busy board, with Board / Office picked. `look`: the second look's name. */
function header(look: string): string {
  return `<header class="topbar">
<div class="brand"><svg width="22" height="22" viewBox="0 0 32 32" class="logo"><rect width="32" height="32" rx="8" fill="#e8763a"/></svg><span class="brand-name">ckanban</span></div>
<div class="select profile-select"><button type="button" class="select-trigger" aria-label="Board"><span class="select-value">kanban</span></button></div>
<div class="look-switch"><div class="segmented look-seg" role="radiogroup"><button role="radio" aria-checked="true" class="on">Board</button><button role="radio" aria-checked="false" title="${look}">${look}</button></div>
<button class="btn ghost icon-label looks-btn">${icon}<span class="label">Looks</span></button></div>
<div class="usage"><button class="pill usage-pill">3 working</button><div class="plan-meters" role="group">${meter("Claude A", "A", 27, true)}${meter("Claude B", "B", 44)}${meter("Claude C", "C", 12)}${meter("Codex", "", 21)}${meter("Gemini", "", 39)}${meter("Grok", "", 9)}</div></div>
<span class="pill warn" title="Restart">Restart waiting · 3 running</span>
<div class="spacer"></div>
<div class="inbox"><button class="inbox-pill"><span class="yt-dot pulse"></span> 14 need you<span class="key-hint kh-plain">I</span></button></div>
<div class="alerts-wrap"><button class="icon-btn alerts-bell" aria-label="Alerts">${icon}</button></div>
<div class="panel-icons" role="group" aria-label="Panels"><button class="panel-icon" aria-label="Team">${icon}<span class="panel-badge">1</span><span class="panel-tip">Team<kbd>T</kbd></span></button><button class="panel-icon" aria-label="Terminal">${icon}<span class="panel-tip">Terminal<kbd>Ctrl+\`</kbd></span></button><button class="panel-icon" aria-label="Files">${icon}<span class="panel-tip">Files<kbd>F</kbd></span></button><button class="panel-icon" aria-label="Browsers">${icon}<span class="panel-tip panel-tip-end">Browsers</span></button></div>
<button class="btn ghost phone-only topbar-icon">${icon}</button>
<button class="btn desktop-only primary">New ticket<span class="key-hint kh-plain">N</span></button>
<div class="header-menu"><button class="icon-btn more-btn" aria-label="More">${icon}</button></div>
</header>`;
}

function page(mode: "light" | "dark", look: string): string {
  return `<!DOCTYPE html><html data-theme="${mode}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="file://${CSS}"></head>
<body><div class="app">${header(look)}</div></body></html>`;
}

type Measure = {
  actionsVisible: boolean;
  buttons: { text: string; client: number; scroll: number }[];
  switchW: number; usageW: number; pillW: number;
  topbarScroll: number; topbarClient: number; docScroll: number; docClient: number;
  /** Pairs of top bar neighbours drawn over each other (the meter track counts as the usage strip's right end). */
  overlaps: string[];
  /** Whether a meter's tip shows whole: the points at its corners are the tip itself, for the first and last meter. */
  tipsWhole: boolean[];
};
const MEASURE = `(() => {
  const w = (s) => Math.round(document.querySelector(s).getBoundingClientRect().width);
  const bar = document.querySelector(".topbar");
  return {
    actionsVisible: [".desktop-only", ".more-btn", ".panel-icon"].every((selector) => {
      const button = bar.querySelector(selector);
      const r = button.getBoundingClientRect();
      return r.width > 0 && r.right <= innerWidth && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }),
    buttons: [...document.querySelectorAll(".look-seg button")].map((b) => ({ text: b.textContent, client: b.clientWidth, scroll: b.scrollWidth })),
    switchW: w(".topbar > .look-switch"), usageW: w(".topbar > .usage"), pillW: w(".topbar > .pill"),
    topbarScroll: bar.scrollWidth, topbarClient: bar.clientWidth,
    docScroll: document.documentElement.scrollWidth, docClient: document.documentElement.clientWidth,
    overlaps: (() => {
      const kids = [...bar.children].filter((e) => e.getBoundingClientRect().width > 0);
      const right = (e) => Math.max(e.getBoundingClientRect().right, ...[...e.querySelectorAll(".plan-meters")].map((m) => m.getBoundingClientRect().right));
      const out = [];
      for (let i = 1; i < kids.length; i++) if (kids[i - 1].getBoundingClientRect().bottom > kids[i].getBoundingClientRect().top &&
        right(kids[i - 1]) > kids[i].getBoundingClientRect().left + 0.5) out.push(kids[i - 1].className + " / " + kids[i].className);
      return out;
    })(),
    tipsWhole: [...document.querySelectorAll(".plan-tip")].filter((_, i, all) => i === 0 || i === all.length - 1).map((t) => {
      // Shown as on hover; a tip lets clicks through, so it takes them for this check only.
      t.style.display = "block";
      t.style.pointerEvents = "auto";
      const r = t.getBoundingClientRect();
      const pts = [[r.left + 2, r.top + 2], [r.right - 2, r.top + 2], [r.left + 2, r.bottom - 2], [r.right - 2, r.bottom - 2]];
      const ok = r.right <= innerWidth && pts.every(([x, y]) => t.contains(document.elementFromPoint(x, y)));
      t.style.display = t.style.pointerEvents = "";
      return ok;
    }),
  };
})()`;

let chrome: Chrome | null = null;
let tab: Page | null = null;
let dir = "";

beforeAll(async () => {
  if (!chromeBin) return;
  dir = mkdtempSync(join(tmpdir(), "header-switch-"));
  chrome = await launchChrome(chromeBin, join(dir, "profile"));
  tab = await Page.open(chrome);
}, 30_000);

afterAll(() => {
  tab?.close();
  chrome?.proc.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function draw(width: number, height: number, mode: "light" | "dark", look = "Office"): Promise<Measure> {
  const p = tab!;
  const file = join(dir, `header-${width}-${mode}.html`);
  writeFileSync(file, page(mode, look));
  await p.size(width, height, false);
  await p.goto(`file://${file}`);
  await p.waitFor("document.readyState === 'complete' && getComputedStyle(document.querySelector('.topbar')).display === 'flex'");
  await p.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
  if (SHOTS) await p.screenshot(join(SHOTS, `header-${width}-${mode}${look === "Office" ? "" : "-long"}.png`));
  return p.eval<Measure>(MEASURE);
}

describe.skipIf(!chromeBin)("the Board / look switch in a full header", () => {
  for (const width of [721, 768, 820, 944]) {
    test(`New ticket, More and panels are reachable at ${width}px`, async () => {
      const m = await draw(width, 844, "light");
      expect(m.docScroll).toBeLessThanOrEqual(width);
      expect(m.actionsVisible).toBe(true);
      expect(m.overlaps).toEqual([]);
    });
  }

  for (const [w, h] of [[1024, 768], [1280, 800], [1440, 900]] as const) {
    for (const mode of ["light", "dark"] as const) {
      test(`${w}x${h} ${mode}: Board and Office show whole, nothing scrolls sideways`, async () => {
        const m = await draw(w, h, mode);
        // Each button is as wide as its words: nothing is cut to "B…" / "O…".
        expect(m.buttons.map((b) => b.text)).toEqual(["Board", "Office"]);
        for (const b of m.buttons) expect(b.client).toBeGreaterThanOrEqual(b.scroll);
        // The header fits its width: no sideways scroll in the bar or the page.
        expect(m.topbarScroll).toBeLessThanOrEqual(m.topbarClient);
        expect(m.docScroll).toBeLessThanOrEqual(m.docClient);
        // Nothing is drawn over its neighbour (the meters once spilled over the Restart pill).
        expect(m.overlaps).toEqual([]);
        // The usage strip and the Restart pill gave way instead, and a meter's tip still shows whole.
        expect(m.tipsWhole).toEqual([true, true]);
      }, 30_000);
    }
  }

  test("a long name of the user's own look still stops at --look-switch-max, with an ellipsis", async () => {
    const m = await draw(1280, 800, "light", "A very long look name the user gave their own look");
    const long = m.buttons[1]!;
    expect(long.client).toBeLessThanOrEqual(150);
    expect(long.scroll).toBeGreaterThan(long.client);
    expect(m.topbarScroll).toBeLessThanOrEqual(m.topbarClient);
  }, 30_000);
});

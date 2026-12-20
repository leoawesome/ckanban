import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
const routines = readFileSync(new URL("../features/schedules/routine.css", import.meta.url), "utf8");
// Phone layouts also run with a mouse. Ignore rules gated on a coarse pointer.
function phone(sheet: string) {
  return Array.from(sheet.matchAll(/@media \(max-width: 720px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
}

test("search options and the field itself accept phone taps", () => {
  expect(phone(css)).toMatch(/\.cmdbar-item,[^{]*\.cmdbar-input input\s*\{[^}]*min-height: var\(--tap\)/);
});
test("routine history gives each phone row its own tap height", () => {
  expect(phone(routines)).toMatch(/\.routine-link \{[^}]*min-height: var\(--tap\)/);
});
test("file rows have a desktop minimum before rounding", () => {
  expect(css).toMatch(/\.files-view \.tree-row \{ min-height: var\(--sp-6\)/);
});
test("the following chat turn cannot cover the avatar target", () => {
  expect(phone(css)).toMatch(/\.chat-log \.turn-av-btn \{[^}]*z-index: var\(--z-raised\)/);
});
test("schedule guidance has a desktop target", () => {
  expect(routines).toMatch(/\.routine-list summary \{[^}]*min-height: var\(--sp-6\)/);
});
test("automation help measures the target independently of its border", () => {
  expect(phone(css)).toMatch(/\.auto-help-btn::after \{[^}]*width: var\(--tap\); height: var\(--tap\)/);
});
test("connection actions have room for short labels", () => {
  expect(phone(css)).toMatch(/\.mcp-actions \.btn \{[^}]*min-width: var\(--tap\)/);
});

for (const selector of [
  "select.feature-picker", "#new-ticket-title", ".link-btn.more-options",
  ".new-board-name", ".tt-edit input:not([type=checkbox])", ".tt-edit .form-actions .btn",
  ".where-we-are .mini-link", ".sched-form-modal label.check-row",
]) {
  test(`${selector} reserves a full phone tap without relying on pointer type`, () => {
    const rules = phone(css).split("}").filter(rule => rule.split("{")[0].includes(selector));
    expect(rules.some(rule => rule.includes("min-height: var(--tap)"))).toBe(true);
    if (selector === ".link-btn.more-options") {
      expect(rules.some(rule => rule.includes("margin-block: 0"))).toBe(true);
    }
  });
}

test("schedule checkbox labels reserve a full desktop click before the phone override", () => {
  const rows = css.split("}").filter(rule => rule.includes(".sched-form-modal label.check-row"));
  expect(rows[0]).toContain("min-height: var(--sp-6)");
});

test("team bot filters keep a full tap width without relying on pointer type", () => {
  const base = css.split("}").find(rule => rule.split("{")[0].trim() === ".tp-fil button");
  expect(base).toContain("min-width: var(--tap)");
});

test("the tile header's plus keeps a full phone tap without growing the header or relying on pointer type", () => {
  const rules = phone(css).split("}").filter(rule => rule.split("{")[0].includes(".tile-head > .icon-btn"));
  const ring = rules.find(rule => rule.split("{")[0].includes("::after"));
  expect(ring).toMatch(/width: var\(--tap\); height: var\(--tap\)/);
  expect(rules.some(rule => !rule.split("{")[0].includes("::after") && rule.includes("position: relative"))).toBe(true);
});

for (const selector of [".changes-back", ".output-back"]) {
  test(`${selector} goes back to the file list from a full phone tap without relying on pointer type`, () => {
    const rules = phone(css).split("}").filter(rule => rule.split("{")[0].split(",").some(s => s.trim() === selector));
    expect(rules.some(rule => rule.includes("min-height: var(--tap)"))).toBe(true);
  });
}

// Pass 6 target sweep: every control it measured under a full tap.
const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const rulesFor = (sheet: string, selector: string) =>
  sheet.replace(/\/\*[\s\S]*?\*\//g, "").split("}").filter(rule => rule.split("{")[0].split(",").some(s => s.trim() === selector));

test("the desktop target size is a token", () => {
  expect(css.includes("--tap-desk: 40px;")).toBe(true);
});

for (const [selector, size] of [
  [".notify-kinds label.board-switch", "var(--tap)"],
  [".segmented button", "var(--tap)"],
  [".tm-scope .segmented button", "var(--tap)"],
  [".sched-presets button", "var(--tap)"],
  [".done-more .show-all", "var(--tap)"],
  [".conn-details > summary", "var(--tap)"],
  [".mcp-actions .btn", "var(--tap)"],
  [".conn-actions .btn", "var(--tap)"],
  [".mcp-target-row .icon-btn.mcp-copy", "var(--tap)"],
] as const) {
  test(`${selector} takes a full phone tap without relying on pointer type`, () => {
    expect(rulesFor(phone(css), selector).some(rule => rule.includes(`min-height: ${size}`))).toBe(true);
  });
}
test("connection Edit keeps a full phone tap width", () => {
  expect(rulesFor(phone(css), ".conn-actions .btn").some(rule => rule.includes("min-width: var(--tap)"))).toBe(true);
});

const desktop = css.replace(/@media[^{]*\{((?:[^{}]|\{[^{}]*\})*)\}/g, "");
for (const selector of [".tm-scope .segmented button", ".sched-presets button"]) {
  test(`${selector} has a 40px desktop target`, () => {
    expect(rulesFor(desktop, selector).some(rule => rule.includes("min-height: var(--tap-desk)"))).toBe(true);
  });
}
// Small text and row buttons keep their look and get an invisible 40px click band.
for (const selector of [".conn-details > summary", ".mcp-actions .btn", ".conn-actions .btn"]) {
  test(`${selector} has a 40px desktop click band`, () => {
    expect(rulesFor(desktop, `${selector}::after`).some(rule => rule.includes("height: var(--tap-desk)"))).toBe(true);
    expect(rulesFor(desktop, selector).some(rule => rule.includes("position: relative"))).toBe(true);
  });
}

test("Keep running is one label at least a full tap tall at every width", () => {
  expect(rulesFor(css, ".browser-keep").some(rule => rule.includes("min-height: var(--tap)"))).toBe(true);
});

test("the night and come-back switches sit in one label a full tap tall", () => {
  expect(source("../features/helper/NotificationsDialog.tsx").includes(`<label className="ch-head hs-sep ch-switch-row">`)).toBe(true);
  expect(source("../features/recap/RecapSection.tsx").includes(`<label className="ch-head ch-switch-row">`)).toBe(true);
  expect(rulesFor(css, ".helper-settings .ch-switch-row").some(rule => rule.includes("min-height: var(--tap)"))).toBe(true);
});

test("desktop Inbox and Alerts take a 40px click without growing", () => {
  const ring = rulesFor(css, ".topbar-btn::before")[0] ?? "";
  expect(ring).toMatch(/width: var\(--tap-desk\); height: var\(--tap-desk\)/);
});

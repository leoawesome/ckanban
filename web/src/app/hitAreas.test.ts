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

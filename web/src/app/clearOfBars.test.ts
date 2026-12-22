import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Messages (Undo and the rest) and the drag labels must stay clear of navigation and in view (pass 8).
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const phone = Array.from(css.matchAll(/@media \(max-width: 720px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
const rule = (sheet: string, selector: string) =>
  sheet.split("}").filter(r => r.split("{")[0].split(",").some(s => s.trim() === selector)).map(r => r.split("{")[1] ?? "");

test("on computers with the dock, messages sit above the dock's strip", () => {
  expect(rule(css, "body:has(.dock) .toaster").some(r => /bottom: var\(--dock-room\)/.test(r))).toBe(true);
});

test("on phones, messages start under the top bar, so Inbox, Alerts and New ticket stay reachable", () => {
  expect(rule(phone, ".toaster").some(r => /top: calc\(var\(--shell-phone\) \+ [^;]*env\(safe-area-inset-top\)\)/.test(r))).toBe(true);
});

test("a dragged card's drop label sticks to the visible top of a tall tile", () => {
  expect(rule(css, ".tile-drop-label").some(r => /position: sticky/.test(r) && /top: /.test(r))).toBe(true);
});

test("on short screens, bringing a search match into view keeps it above the pinned phone bar", () => {
  expect(css).toMatch(/\.app-col:has\(> \.board\.bento\) \{[^}]*scroll-padding-bottom: /);
});

test("the board scrolls clear of the floating dock without a reserved strip", () => {
  expect(rule(css, ".app:has(.dock) .app-row")).toHaveLength(0);
  expect(rule(css, ".app:has(.dock) .board.bento").some(r => r.includes("padding-bottom: var(--dock-room)"))).toBe(true);
});

test("the top bar is 56px on computers and phones, with full-size buttons inside", () => {
  expect(css).toMatch(/--shell-height: 56px;\s*--shell-phone: 56px;/);
  expect(rule(css, ".silver-header .more-btn").some(r => /width: var\(--tap-desk\); height: var\(--tap-desk\)/.test(r))).toBe(true);
  expect(css).toMatch(/--ai-chat-top: calc\(var\(--shell-height\)/);
});

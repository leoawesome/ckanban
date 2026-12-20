import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const short = Array.from(css.matchAll(/@media \(max-height: 480px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
const rule = (sheet: string, selector: string) =>
  sheet.split("}").filter(r => r.split("{")[0].split(",").some(s => s.trim() === selector)).join("}");

// A phone on its side: banners such as the notifications notice scroll away with the board, one scroller for all.
test("on short screens the board column is the one scroller and banners scroll away with it", () => {
  expect(rule(short, ".app-col:has(> .board.bento)")).toContain("overflow-y: auto");
  const board = rule(short, ".app-col > .board.bento");
  expect(board).toContain("flex: none");
  expect(board).toContain("overflow: visible");
});
test("on short screens tiles grow with their cards instead of scrolling inside the board", () => {
  const body = rule(short, ".app .app-col > .board.bento .column-body");
  expect(body).toContain("max-height: none");
  expect(body).toContain("overflow: visible");
});

// Focusing Send must not scroll the chat window's own top controls out of view.
test("the floating chat window can't be scrolled by focus", () => {
  expect(rule(css, ".ai-chat")).toContain("overflow: clip");
});
test("on short phones the bottom bar stays pinned while the board scrolls under it", () => {
  const bar = rule(short, ".app-col:has(> .board.bento) > .phone-nav");
  expect(bar).toContain("position: sticky");
  expect(bar).toContain("bottom: 0");
});
test("on short screens the open chat window may use the dock's strip so the draft and history both fit", () => {
  expect(rule(short, ".app:has(.dock)")).toContain("--chat-floor: var(--sp-3)");
});

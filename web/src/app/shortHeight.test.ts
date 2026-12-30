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

// Pass 10: with the update notice and the notifications notice both showing at 720x390, Schedules' detail was 1px
// high, Board settings' Save sat under the phone bar and Team's list was 0px. Every page shares the board's one scroller.
// Selectors with :is(...) hold commas, so these rules are matched by their whole selector.
const whole = (sheet: string, selector: string) =>
  sheet.split("}").filter(r => r.split("{")[0].replace(/\s+/g, " ").trim() === selector).join("}");
const narrowShort = Array.from(css.matchAll(/@media \(max-height: 480px\) and \(max-width: 720px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
const wideShort = Array.from(css.matchAll(/@media \(max-height: 480px\) and \(min-width: 721px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
const pages = ".app-col:has(> :is(.routine-page, .settings-page, .team-page))";
test("on short screens Schedules, Automations, settings, Connections and Team scroll with the notices", () => {
  expect(whole(short, pages)).toContain("overflow-y: auto");
  const page = whole(short, ".app-col > :is(.routine-page, .settings-page, .team-page)");
  expect(page).toContain("flex: none");
  expect(page).toContain("overflow: visible");
  expect(whole(short, `${pages} > .phone-nav`)).toContain("position: sticky");
});
test("on short screens page titles, tabs and filters scroll with the list instead of squeezing it", () => {
  expect(whole(narrowShort, ".app-col > .routine-page :is(.routine-columns, .routine-list, .routine-content)")).toContain("overflow: visible");
  expect(whole(short, ".app-col > .team-page :is(.tp-list, .tp-side, .tp-single)")).toContain("overflow: visible");
});
test("on short computers Schedules keeps its list and detail side by side, each scrolling in a full-height page", () => {
  expect(whole(wideShort, ".app-col > .routine-page")).toContain("height: 100%");
});
test("on short screens Save stays pinned just above the phone bar", () => {
  const foot = whole(short, ".app-col > :is(.settings-page, .team-page) .bset-foot");
  expect(foot).toContain("position: sticky");
  expect(foot).toContain("bottom: var(--phone-nav-h)");
  expect(css).toMatch(/--phone-nav-h: 0px;/);
});
// Pass 10: Shift+Tab from the floating chat moved focus through dock buttons hidden under the chat.
test("a dock button with keyboard focus lifts the dock above the floating chat", () => {
  expect(rule(css, ".dock:has(:focus-visible)")).toContain("z-index: calc(var(--z-ai-float) + 1)");
});

// A phone on its side (844x390): the Chat page was 480px tall there, so its message box started under the dock.
test("on a phone on its side the Chat page fits the window, so its message box stands above the dock", () => {
  const page = whole(wideShort, ".app-col > .team-page.chat-page");
  expect(page).toContain("flex: 1");
  expect(page).not.toMatch(/[^-]height: 480px/);
});
test("with the keyboard open sideways the dock makes room for the Chat page's message box", () => {
  const typing = Array.from(css.matchAll(/@media \(max-height: 299px\) and \(min-width: 721px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
  expect(whole(typing, ".app:has(.chat-page) :is(.dock, .chatp-corner)")).toContain("display: none");
  expect(whole(typing, ".app:has(.dock) .chatp.narrow > :is(.chatp-mates, .chatp-chat, .chatp-side), .app:has(.dock) .chatp.narrow > .chatp-web-box > :not([data-full]), .app:has(.dock) .chatp.wide > .chatp-chat")).toContain("padding-bottom: 0");
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// Messages (Undo and the rest) and the drag labels must stay clear of navigation and in view (pass 8).
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const phone = Array.from(css.matchAll(/@media \(max-width: 720px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
const rule = (sheet: string, selector: string) =>
  sheet.split("}").filter(r => r.split("{")[0].split(",").some(s => s.trim() === selector)).map(r => r.split("{")[1] ?? "");

test("on computers messages and the other floating strips stand in the middle of the page beside the icon column", () => {
  expect(rule(css, ":root:has(.rail)").join()).toContain("--page-left: var(--rail-w)");
  for (const s of [".toaster", ".landed-banner", ".share-float"]) expect(rule(css, s).join()).toContain("left: calc(50% + var(--page-left) / 2)");
});

test("the icon column has its own room at the left, and no bottom strip is kept for a bar", () => {
  expect(rule(css, ".app:has(> .rail)").join()).toContain("padding-left: var(--rail-w)");
  expect(css).not.toMatch(/--dock|\.dock(?!-live)\b/);
});

test("on phones, messages start under the top bar, so Search and New ticket stay reachable", () => {
  expect(rule(phone, ".toaster").some(r => /top: calc\(var\(--shell-phone\) \+ var\(--share-bar\) \+ [^;]*var\(--safe-top\)\)/.test(r))).toBe(true);
});

test("a dragged card's drop label sticks to the visible top of a tall tile", () => {
  expect(rule(css, ".tile-drop-label").some(r => /position: sticky/.test(r) && /top: /.test(r))).toBe(true);
});

test("on short screens, bringing a search match into view keeps it above the pinned phone bar", () => {
  expect(css).toMatch(/\.app-col:has\(> \.board\.bento\) \{[^}]*scroll-padding-bottom: /);
});

test("the board scrolls clear of the floating faces without a reserved strip", () => {
  expect(rule(css, ".app:has(.rail) .app-row")).toHaveLength(0);
  expect(rule(css, ".app:has(.rail) .board.bento").some(r => /(?<!-)padding-bottom: max\(var\(--sp-6\), var\(--faces-end\)\);/.test(r))).toBe(true);
});

test("the top bar is 56px on computers and phones, with full-size buttons inside", () => {
  expect(css).toMatch(/--shell-height: 56px;\s*--shell-phone: 56px;/);
  expect(rule(css, ".silver-header .more-btn").some(r => /width: var\(--tap-desk\); height: var\(--tap-desk\)/.test(r))).toBe(true);
  expect(css).toMatch(/--ai-chat-top: calc\(var\(--shell-height\)/);
});

test("no page leaves a strip under or beside it: scrollers end clear of the faces", () => {
  expect(css).not.toMatch(/\.app-row:not\([^{]*\{[^}]*margin-bottom/);
  expect(css).not.toMatch(/\.app-col:has\(> :is\([^{]*\.routine-page[^{]*\{[^}]*padding-right/);
  const block = (selector: string) => css.split("}").find(r => r.split("{")[0].includes(selector) && r.includes("padding-bottom"))?.split("{")[1] ?? "";
  expect(block(".app-col :is(.routine-list, .bset-side)")).toContain("padding-bottom: var(--sp-6)");
  const right = css.match(/\.app-col :is\((\.routine-content[^)]*)\)\s*\{([^}]*)\}/)!;
  for (const s of [".tp-list", ".tp-side", ".tp-single", ".phone-inbox", ".messages-page", ".form.mcp"]) expect(right[1]).toContain(s);
  expect(right[2]).toContain("padding-bottom: max(var(--sp-6), var(--faces-end))");
  expect(rule(css, ".app:has(.rail):has(.ai-fab) .app-col .bset-foot").join()).toContain("var(--ai-face)");
  // Settings without their Save bar: the page itself ends clear of the faces.
  expect(rule(css, ".app:has(.rail) .app-col .bset-pane:last-child").join()).toContain("padding-bottom: max(var(--sp-6), var(--faces-end))");
});

test("pages end at an open side panel, so it hides none of their buttons", () => {
  expect(css).toMatch(/\.app-col > :is\(\.routine-page, \.settings-page, \.team-page, \.messages-page\) \{ padding-right: var\(--page-cover\)/);
  expect(rule(css, ".app:has(.rail) .app-col > .phone-inbox").join()).toContain("var(--page-cover)");
});

// A phone on its side: the faces cover the right edge from top to bottom, so scrolling can't free a button there.
test("on short screens Team, Memory and Dreaming end left of the faces, their top row and Defaults too", () => {
  const short = Array.from(css.matchAll(/@media \(max-height: 480px\) and \(min-width: 721px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
  expect(short).toMatch(/\.team-page[^{]*\{ --faces-w: calc\([^;]*var\(--ai-face\)/);
  expect(short).toMatch(/\.team-page :is\(\.tp-list, \.tp-side, \.tp-single\) \{ padding-right: var\(--faces-w\)/);
  expect(short).toMatch(/\.team-page :is\(\.tp-top, \.bset-scope, \.bset-pane\) \{ padding-right: calc\(var\(--faces-w\)/);
});

// Every other page's own controls at the right edge, measured at 844x390: New schedule, Browse… and the switches, Answer and
// Open, a connection's Add and Refresh.
test("on short screens Schedules, Board settings, Connections, the Inbox and a message end left of the faces too", () => {
  const short = Array.from(css.matchAll(/@media \(max-height: 480px\) and \(min-width: 721px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
  const [, sized] = short.match(/\.app-col > :is\(([^)]*)\) \{ --faces-w: calc\(var\(--right-cover/) ?? [];
  for (const page of [".team-page", ".routine-page", ".settings-page", ".phone-inbox", ".messages-page"]) expect(sized).toContain(page);
  for (const part of [/\.routine-page > header \{/, /\.routine-page :is\(\.routine-content, \.routine-empty\) \{/, /\.settings-page \.bset-pane \{/,
    /\.connections-page :is\(\.form\.mcp, \.cx-bar, \.cx-body\) \{/, /\.phone-inbox \{/, /\.messages-page \.messages-body \{/]) {
    expect(short).toMatch(new RegExp(`${part.source}[^}]*padding-right: [^;]*var\\(--faces-w\\)`));
  }
  // Beside an open side panel Schedules has no room for two columns: the list stands over the detail with its own scroll.
  expect(short).toMatch(/\.side-panels:not\(\[hidden\]\)\) [^{]*\.routine-columns \{ flex-direction: column/);
  expect(short).toMatch(/\.side-panels:not\(\[hidden\]\)\) [^{]*\.routine-list \{[^}]*max-height: [^}]*padding-right: [^;]*var\(--faces-w\)/);
  // The board keeps its equal margins.
  expect(short).not.toMatch(/\.board\.bento[^{]*\{[^}]*padding-right/);
});

// The same screens: a notice strip's buttons sit at its right end, under the faces. The strips stand beside the pages in
// the column, so a page that already ends left of the faces gets the room once.
test("on short screens the notice strips under the top bar end left of the faces, on every page", () => {
  const short = Array.from(css.matchAll(/@media \(max-height: 480px\) and \(min-width: 721px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
  expect(short).toMatch(/\.app-col > :is\([^)]*\.banner, \.access-open\) \{ --faces-w: calc\([^;]*var\(--ai-face\)/);
  expect(short).toMatch(/\.app-col > :is\(\.banner, \.access-open\) \{ padding-right: [^;]*var\(--faces-w\)/);
  expect(short).not.toMatch(/\.app-col (?:> )?\{[^}]*padding-right/);
  // An open ticket covers the page behind it: counting its width would squeeze the strips' words and move the page.
  expect(short).toMatch(/\.app:has\(\.rail\):has\(\.ai-fab\):has\(\.drawer-wrap\) \.app-col > :is\([^)]*\.banner, \.access-open\) \{ --faces-w: calc\(var\(--ai-face\) \+ var\(--sp-5\)\)/);
});

// "Get alerts on this phone?" is fixed above the bottom bar, where a page keeps Save.
test("the phone's alerts card hides while a window, a menu or the phone's search is open or a Save bar shows", () => {
  const hides = css.split("}").filter((r) => /display: none/.test(r)).map((r) => r.split("{")[0].trim());
  expect(hides).toContain("body:has(.overlay, .menu-sheet, .bset-foot, .board-search-done) .push-prompt");
  expect(hides).toContain("body:has(.drawer-wrap, .ai-chat, .side-panels:not([hidden]), .chatp.web) .push-prompt.pc");
  expect(css).toContain("@media (max-width: 1439px) { body:has(.toaster .toast) .push-prompt.pc { display: none; } }");
  expect(css).toContain("@media (max-height: 359px) { .push-prompt.pc { display: none; } }");
});

test("New ticket's buttons stay at the bottom of a short, wide window, but not over the field with the keyboard open", () => {
  const short = css.match(/@media \(min-width: 721px\) and \(min-height: 300px\) and \(max-height: 480px\) \{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? "";
  expect(rule(short, ".form-actions.new-ticket-actions").some(r => /position: sticky; bottom: 0/.test(r))).toBe(true);
  expect(rule(short, ".modal.new-ticket-modal").some(r => /max-height: 100%; overflow-y: auto/.test(r))).toBe(true);
});

test("why a save was refused stands on New ticket's pinned buttons, upright phone with the keyboard open too", () => {
  const phone = css.match(/@media \(min-height: 300px\) and \(max-height: 480px\), \(min-height: 300px\) and \(max-width: 720px\) \{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] ?? "";
  expect(rule(phone, ".new-ticket-modal .form > .form-error").some(r => /position: sticky; bottom: var\(--under\)/.test(r))).toBe(true);
});

test("a touch tablet always shows a column's fold button and a connection's Copy", () => {
  // Hidden for touch only at phone width, and the touch rule stands after the one that hides Copy until the mouse is there.
  expect(css.match(/[^{}]*\{ \.column-head \.column-collapse \{ display: none; \}/g)?.map((r) => r.trim().replace(/ \{.*/s, ""))).toEqual(["@media (max-width: 720px) and (pointer: coarse)"]);
  const shown = css.indexOf("@media (hover: none) { .conn-card .mcp-target-row .icon-btn { opacity: 1; } }");
  expect(shown).toBeGreaterThan(css.indexOf(".conn-card .mcp-target-row .icon-btn { opacity: 0; }"));
});

// Without it the margin that makes room for the bar moves the whole body down, and the window itself scrolls by the bar's height.
test("the room for the sharing bar stays inside the page, so the window never scrolls", () => {
  expect(rule(css, ".app").some(r => /margin-top: var\(--share-bar\)/.test(r))).toBe(true);
  expect(rule(css, "#root").some(r => /display: flow-root/.test(r))).toBe(true);
});

test("the Chat page's lists hold their hidden words, so nothing can slide the whole page up", () => {
  for (const s of [".chatp-mates-list", ".chatp-scroll"]) expect(rule(css, s).some(r => /position: relative/.test(r) && /overflow-y: auto/.test(r))).toBe(true);
});

test("a teammate's Answer and Settings rows stay beside the floating faces, even halfway down", () => {
  const side = rule(css, ".app:has(.rail):has(.ai-fab) .tp-side:has(.tp-hd)").join();
  expect(side).toContain("padding-inline: calc(var(--ai-face) + var(--sp-5))");
});

test("schedule and automation details clear the faces halfway down and stay put behind a ticket", () => {
  const desktop = css.matchAll(/@media \(min-width: 721px\) and \(min-height: 481px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g);
  const sheet = Array.from(desktop, m => m[1]).join("\n");
  const app = ".app:has(.rail):has(.ai-fab)";
  const detail = rule(sheet, app + " .routine-content").join();
  expect(detail).toContain("--routine-cover: calc(var(--right-cover, 0px) - var(--page-cover))");
  expect(detail).toContain("padding-inline: max(0px, calc(var(--ai-face) + 2 * var(--sp-5) - var(--sp-7) - var(--routine-cover)))");
  expect(rule(sheet, app + ":has(.drawer-wrap) .routine-content").join()).toContain("--routine-cover: calc(var(--routine-panel) - var(--page-cover))");
  // With Files open at 1280, counting the ticket changes the page inset from 440 to 640.
  const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  expect(appSource).toContain("const routinePanel = panelOpen && routineShown ? panelPlace(panels.state.width, windowWidth, 0).width : 0");
  expect(appSource).toContain("pageCover(routineShown ? routinePanel : rightCover, windowWidth)");
  expect(rule(sheet, app + ":not(:has(.side-panels:not([hidden]))) .routine-content").join()).toContain("--faces-end: 0px");
});

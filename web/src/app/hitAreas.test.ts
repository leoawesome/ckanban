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
test("file rows take a 40px desktop click so a low click can't open the next file", () => {
  expect(css).toMatch(/\.files-view \.tree-row \{ min-height: var\(--tap-desk\)/);
});
test("file rows take a full tap on touch and phone widths", () => {
  expect(css).toMatch(/@media \(max-width: 720px\), \(pointer: coarse\) \{\s*\.files-view \.tree-row \{ min-height: var\(--tap\)/);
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
  [".notify-reach", "var(--tap)"],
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
for (const selector of [".tm-scope .segmented button", ".sched-presets button", ".notify-reach"]) {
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

test("desktop Inbox reserves 40px in the layout, so its click area can't overlap its neighbour's", () => {
  const base = rulesFor(css, ".rail-item").join("}");
  expect(base).toMatch(/width: var\(--tap-desk\); height: var\(--tap-desk\)/);
  // An invisible ring wider than the button would reach into its neighbour.
  expect(rulesFor(css, ".rail-item::before")).toHaveLength(0);
});

test("notification event rows are one 40px label on desktop and a full tap on touch", () => {
  expect(rulesFor(desktop, ".notify-kinds label.board-switch").some(rule => rule.includes("min-height: var(--tap-desk)"))).toBe(true);
  const coarse = Array.from(css.matchAll(/@media \(pointer: coarse\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
  expect(rulesFor(coarse, ".notify-kinds label.board-switch").some(rule => rule.includes("min-height: var(--tap)"))).toBe(true);
  // Rows touch, so the gap between them can't swallow a click either.
  expect(rulesFor(desktop, ".notify-kinds").some(rule => rule.includes("row-gap: 0"))).toBe(true);
});

test("Changes line rows are a full tap tall on touch and phone widths", () => {
  expect(css).toMatch(/@media \(max-width: 720px\), \(pointer: coarse\) \{\s*\.diff-table \{ --comment-size: var\(--tap\); \}/);
  expect(rulesFor(css, ".diff-table .dl:has(.add-cmt) td").some(rule => rule.includes("line-height: var(--comment-size)"))).toBe(true);
  // The height holds the tap, so a wrapped line's rows don't have to stand a tap apart.
  expect(rulesFor(css, ".diff-table .dl:has(.add-cmt) td.code").some(rule => /height: var\(--comment-size\); line-height: 20px/.test(rule))).toBe(true);
});

// Pass 8: the top bar's tools, menu rows and command search rows each take a 40px click on computers.
test("Terminal, Files and Browsers each hold a 40px square in the top bar", () => {
  const base = rulesFor(desktop, ".panel-icon").find(rule => rule.includes("width:"));
  expect(base).toMatch(/width: var\(--tap-desk\); height: var\(--tap-desk\)/);
});
test("single-line menu rows take a 40px click on computers and a full tap on phones", () => {
  expect(rulesFor(desktop, ".menu-item").some(rule => rule.includes("min-height: var(--tap-desk)"))).toBe(true);
  expect(rulesFor(phone(css), ".menu-item").some(rule => rule.includes("min-height: var(--tap)"))).toBe(true);
});
test("command search rows take a 40px click on computers and keep the phone tap", () => {
  expect(rulesFor(desktop, ".cmdbar-item").some(rule => rule.includes("min-height: var(--tap-desk)"))).toBe(true);
  expect(phone(css)).toMatch(/\.cmdbar-item,[^{]*\{[^}]*min-height: var\(--tap\)/);
});

// Pass 9 class sweep: on computers, an icon button beside another control holds a 40px square of its own, so a click
// 19px off its centre can't land on the neighbour. Every such button is listed here (the measuring script in the
// ticket's outputs found them); the squares are real boxes, not invisible rings, so neighbours can't overlap.
const wide = Array.from(css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/@media \(min-width: 721px\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]).join("\n");
for (const selector of [
  ".file-viewer-head .icon-btn.tiny",          // Files preview: Copy path, Open in default app
  ".head-row1 > .icon-btn",                    // ticket view: Close
  ".head-row1 .ticket-menu-wrap > .icon-btn",  // ticket view: Ticket actions
  ".sp-head .sp-icon",                         // Files, Terminal, Team: More, Close
  ".qc-float-head .qc-hbtn",                   // floating chat: Bigger or Smaller window, Minimise
  ".qc-float-head .header-menu .icon-btn",     // floating chat: Chat actions
  ".alert-more-btn",                           // Inbox: More for this alert
  ".output-row .share-dots",                   // Outputs: Share
  ".image-pick-group .btn.image-pick.shot-pick", // composer: Screenshot part of the screen
]) {
  test(`${selector} holds a 40px desktop square beside its neighbours`, () => {
    const rules = rulesFor(wide, selector);
    expect(rules.some(rule => /(min-)?width: var\(--tap-desk\)/.test(rule))).toBe(true);
    expect(rules.some(rule => /(min-)?height: var\(--tap-desk\)/.test(rule))).toBe(true);
    expect(rulesFor(wide, `${selector}::before`).concat(rulesFor(wide, `${selector}::after`))).toHaveLength(0);
  });
}

test("an alert's ⋯ and a Sites row's button keep the full tap on a wide touch screen (a phone on its side)", () => {
  const at = css.indexOf("@media (min-width: 721px) and (pointer: coarse) {");
  // After the 40px desktop squares, or those would win.
  expect(at).toBeGreaterThan(css.lastIndexOf("width: var(--tap-desk); height: var(--tap-desk)"));
  const touch = css.slice(at, css.indexOf("\n}", at));
  expect(touch).toMatch(/\.alert-more-btn \{ width: var\(--tap\); height: var\(--tap\); \}/);
  expect(touch).toMatch(/\.bw-signed-side \.btn\.small \{ min-height: var\(--tap\); \}/);
});

test("the ticket title gives way before the 40px head buttons do", () => {
  expect(rulesFor(wide, ".head-row1 > .head-who").some(rule => rule.includes("min-width: 0"))).toBe(true);
});

test("on computers a message is cut to two lines like on phones, so a stack of Undo messages stays short", () => {
  expect(rulesFor(desktop, ".toast:not(.error) .toast-text").some(rule => rule.includes("-webkit-line-clamp: 2"))).toBe(true);
});
test("a connection's own page scrolls, so Save, Sign out and Remove can be reached", () => {
  expect(css).toMatch(/\.connections-page \.cx-body \{ min-height: 0; overflow-y: auto; \}/);
});
test("an error under an empty page's buttons takes its own line and wraps", () => {
  expect(css).toMatch(/\.empty-state-actions \.form-error \{ width: 100%; overflow-wrap: anywhere; \}/);
  // A column that may wrap put the error in a second column, past a phone's right edge.
  expect(phone(css)).toMatch(/\.empty-state-actions \{[^}]*flex-wrap: nowrap/);
});
test("the primary Inbox action sits at the right on touch", () => {
  expect(css).toMatch(/\.inbox-actions \{ flex-direction: row-reverse; justify-content: flex-start; \}/);
});
test("a question form's Details takes a full phone tap, and photos above and links in its text keep theirs", () => {
  expect(phone(css)).toMatch(/\.qcontext summary::after \{[^}]*height: var\(--tap\)/);
  expect(phone(css)).toMatch(/\.qphotos \+ \.qcontext \{ margin-top: var\(--sp-4\)/);
  expect(phone(css)).toMatch(/\.qcontext > \.qmd \{ position: relative/);
});

test("a top bar menu row with a count and keys stays on one line", () => {
  expect(css).toMatch(/\n\.topbar \.header-menu-list \{ width: max-content; min-width: var\(--topbar-menu-w\); \}/);
  expect(css).toMatch(/\n\.header-menu-list \.need-chip, \.menu-keys \{[^}]*flex: none;[^}]*white-space: nowrap;/);
  expect(css).toMatch(/\n\.menu-keys \{[^}]*margin-left: auto;/);
});

test("menu rows get a full tap even on wide touch screens", () => {
  const touch = Array.from(css.matchAll(/@media \(pointer: coarse\) \{((?:[^{}]|\{[^{}]*\})*)\}/g), m => m[1]);
  const selectors = touch.flatMap(block => block.split("}").flatMap(rule => {
    const [names, styles] = rule.split("{");
    return styles?.includes("min-height: var(--tap)") ? names.split(",").map(s => s.trim()) : [];
  }));
  for (const row of [
    ".menu-item", ".goto .menu-item", ".select-item", ".tag-option", ".theme-opt", ".slash-item",
    ".snippet-item", ".hd-pop > div", ".hd-round-pick", ".hd-round-sum", ".inbox-snoozed-toggle", ".parent-option",
    ".waiting-list button", ".inbox-menu .show-more-row",
  ]) expect(selectors).toContain(row);
});

test("Outputs folders and files fit their menu in either layout", () => {
  expect(css).toContain(".output-files .tree-row { min-height: var(--tap-desk)");
  expect(css).toMatch(/@media \(max-width: 720px\), \(pointer: coarse\) \{\s*\.output-files \.tree-row \{ min-height: var\(--tap\)/);
});

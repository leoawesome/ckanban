import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
let chat: React.ReactNode;
mock.module("../chat/Chat", () => ({ Chat: ({ formRequest, onFormCount }: { formRequest: number; onFormCount: (count: number | null) => void }) =>
  chat ?? <button data-jump={formRequest} onClick={() => onFormCount(null)}>Submit</button>, AiNote: () => null }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketDrawer } = await import("./TicketDrawer");
const { aliasVersion } = await import("../../lib/models");
const { api } = await import("../../lib/api");
const { setHelperStatus } = await import("../helper/helper");
const { onlyBaseLayers } = await import("../../lib/layers");

const profile = { slug: "sample", provider: "claude" } as Profile;
const ticket = { id: "sample", teammate: "claude", title: "A full title", body: "Original", status: "planning", sessionStarted: true, tags: [], createdAt: new Date().toISOString() } as unknown as Ticket;
const writes: unknown[] = [];
const moves: string[] = [];
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (init?.method === "PATCH") writes.push(JSON.parse(String(init.body)));
  return url.endsWith("/tickets/sample") ? Response.json(ticket) : new Response("", { status: 404 });
}) as unknown as typeof fetch;

let root: ReturnType<typeof createRoot>;
const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) => document.querySelector<T>(selector)!;
async function click(selector: string) {
  await act(async () => {
    const button = find(selector);
    button.focus();
    button.click();
  });
}
function type(selector: string, value: string) {
  act(() => {
    const box = find<HTMLTextAreaElement>(selector);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function mount(width: number, onClose = () => {}, current = ticket) {
  window.happyDOM.setViewport({ width, height: 844 });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(TicketDrawer, { profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose, onMove: (to: string) => moves.push(to) })));
}
afterEach(() => {
  act(() => root.unmount());
  writes.length = 0;
  chat = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
});

test("desktop title opens the sidebar and close returns focus; the title closes it too", async () => {
  localStorage.setItem("ckanban.detailsOpen", "0");
  await mount(1280);
  await click(".ticket-title");
  expect(find(".ticket-title").getAttribute("aria-expanded")).toBe("true");
  expect(find(".ticket-sheet")).toBeNull();
  expect(find(".ticket-face").textContent).toContain("@claude");
  await click('[aria-label="Close details"]');
  expect(document.activeElement === find(".ticket-title")).toBe(true);
  expect(find(".ticket-title").getAttribute("aria-expanded")).toBe("false");
  for (const open of ["true", "false"]) {
    await click(".ticket-title");
    expect(find(".ticket-title").getAttribute("aria-expanded")).toBe(open);
    expect(document.activeElement === find(".ticket-title")).toBe(true);
  }
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", metaKey: true })); });
  expect(find(".ticket-title").getAttribute("aria-expanded")).toBe("true");
});

type DrawerProps = React.ComponentProps<typeof TicketDrawer>;
const render = (current: Ticket, more: Partial<DrawerProps> = {}) => act(async () => root.render(createElement(TicketDrawer, {
  profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose() {}, ...more } as DrawerProps)));
const menuRow = (name: string) => [...document.querySelectorAll<HTMLButtonElement>(".ticket-menu .menu-item")].find((b) => b.querySelector(".menu-label")!.textContent === name)!;
const key = (k: string) => act(async () => { find(".panel").dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });

test("the top of a ticket on a computer keeps only ⋯ and Close; pin from the menu, unpin from the title, P does both", async () => {
  const pins: boolean[] = [];
  const onPin = (on: boolean) => { pins.push(on); };
  await mount(1280);
  await render(ticket, { onPin });
  expect([...document.querySelectorAll(".head-row1 button")].filter((b) => !b.closest(".head-who")).map((b) => b.getAttribute("aria-label"))).toEqual(["Ticket actions", "Close"]);
  expect(!!find(".title-pin")).toBe(false);
  await click(".more-btn");
  await act(async () => menuRow("Pin to top").click());
  expect(!!find(".ticket-menu")).toBe(false);
  await render({ ...ticket, pinnedAt: ticket.createdAt } as Ticket, { onPin });
  await click(".title-pin");
  expect(document.activeElement === find(".ticket-title")).toBe(true);
  await key("p");
  expect(pins).toEqual([true, false, false]);
});

test("next and previous: from the menu and the keys, greyed at the ends", async () => {
  const went: string[] = [];
  const nav = (prev: string | null, next: string | null) => ({ nav: { prev, next, go: (id: string) => { went.push(id); } } });
  await mount(1280);
  await render(ticket, nav("before", "after"));
  for (const k of ["j", "ArrowDown", "k", "ArrowUp"]) await key(k);
  expect(went.splice(0)).toEqual(["after", "after", "before", "before"]);
  for (const name of ["Next ticket", "Previous ticket"]) {
    await click(".more-btn");
    await act(async () => menuRow(name).click());
  }
  expect(went.splice(0)).toEqual(["after", "before"]);
  await render(ticket, nav(null, null));
  await click(".more-btn");
  for (const name of ["Next ticket", "Previous ticket"]) {
    expect(menuRow(name).getAttribute("aria-disabled")).toBe("true");
    await act(async () => menuRow(name).click());
  }
  expect(went).toEqual([]);
});

test("phone: Pin is in the top bar's ⋯, the keyboard goes back to it, and . opens it; Next and Previous are not there", async () => {
  const pins: boolean[] = [];
  await mount(390);
  await render(ticket, { onPin: (on) => { pins.push(on); }, nav: { prev: "before", next: "after", go() {} } });
  await click(".head-row1 .more-btn");
  expect(menuRow("Next ticket") ?? menuRow("Previous ticket")).toBeUndefined();
  await act(async () => menuRow("Pin to top").click());
  expect(pins).toEqual([true]);
  expect(!!find(".ticket-menu")).toBe(false);
  expect(document.activeElement === find(".head-row1 .more-btn")).toBe(true);
  await key(".");
  expect(!!find(".ticket-menu")).toBe(true);
});

test("phone: Back closes the top bar's ⋯ and gives the keyboard back to it", async () => {
  await mount(390);
  await click(".head-row1 .more-btn");
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); history.back(); await new Promise((r) => setTimeout(r, 30)); });
  expect(!!find(".ticket-menu")).toBe(false);
  expect(document.activeElement === find(".head-row1 .more-btn")).toBe(true);
});

test("phone: a window opened from the top bar's ⋯ gives the keyboard back to ⋯", async () => {
  await mount(390);
  await click(".head-row1 .more-btn");
  await act(async () => { menuRow("Delete ticket…").click(); await new Promise((r) => setTimeout(r, 30)); });
  expect(!!find(".ticket-menu")).toBe(false);
  expect(find(".confirm h3").textContent).toContain("Delete");
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".confirm button")].find((b) => b.textContent!.startsWith("Cancel"))!.click(); await new Promise((r) => setTimeout(r, 30)); });
  expect(find(".confirm")).toBeNull();
  expect(document.activeElement === find(".head-row1 .more-btn")).toBe(true);
});

for (const width of [390, 1280]) test(`the details hold what left the top: the plan used and the alert with its message, at ${width}px`, async () => {
  const kept = api.ticketUsage;
  const share = { now: null, total: 6, helpers: 0, window: null, pctPerUsd: null };
  api.ticketUsage = (async () => ({ runs: [{}], windowError: null, plans: { claude: { fiveHour: share, week: { ...share, total: 1.2 } }, codex: null } })) as never;
  const line = "Urgent: Phone 14:02; reminders stopped when you opened this";
  try {
    await mount(width, undefined, { ...ticket, runCount: 1 } as Ticket);
    await act(async () => setHelperStatus({ on: true, lines: { "sample/sample": line }, lineMsg: { "sample/sample": "m1" } } as never));
    expect(find(".panel-head").textContent).not.toContain("5-hour");
    expect(document.querySelectorAll(".panel-head a").length).toBe(0);
    if (width < 720) await click(".phone-who .ticket-title");
    await click(".view-details");
    const plan = [...document.querySelectorAll<HTMLElement>(".ts-rows .ts-row")].find((r) => r.textContent!.startsWith("Plan used"))!;
    expect(plan.textContent).toBe("Plan used6% of 5-hour · 1.2% of week");
    expect(plan.title).toContain("6% of your 5-hour plan window");
    expect(find(".ts-rows details summary").textContent).toBe("Alerts");
    const alert = find<HTMLAnchorElement>(".ts-rows details a");
    expect(alert.textContent).toContain(line);
    expect(alert.getAttribute("href")).toContain("m1");
  } finally {
    api.ticketUsage = kept;
    act(() => setHelperStatus({ on: false, lines: {} } as never));
  }
});

for (const [kind, label, tone] of [["review", "Ready for review", "ok"], ["blocked", "Blocked", "err"], ["failed", "Run failed", "err"]] as const) {
  test(`the top says "${label}" in plain words, the same on a computer and a phone`, async () => {
    const waiting = { ...ticket, status: "review", attention: { kind, label, since: ticket.createdAt } } as unknown as Ticket;
    await mount(1280, undefined, waiting);
    expect(find(".head-status").textContent).toContain(`· ${label}`);
    expect(find(".head-state").className).toBe(`head-state tone-${tone}`);
    expect(find(".head-status").textContent).not.toContain("Your turn");
    act(() => root.unmount());
    document.body.innerHTML = "";
    await mount(390, undefined, waiting);
    expect(find(".pw-word").textContent).toBe(label);
    expect(find(".pw-details").querySelector("svg")).toBeNull();
  });
}

test("phone opens columns only on request, preserves edits on cancelled dismissal and saves", async () => {
  await mount(390);
  await click(".phone-who .ticket-title");
  expect(find(".ts-title").textContent).toContain(ticket.title);
  expect(find(".ts-cols")).toBeNull();
  expect(find(".ticket-sheet > .ticket-work-details")).toBeNull();
  expect(find(".ticket-sheet .ticket-footer").textContent).toContain("Start work");
  await click(".view-details");
  expect(find(".ts-rows").textContent).toContain("Chat memory used");
  await click(".view-brief");
  await click(".ts-row[aria-expanded]");
  expect(find(".ts-col.current").textContent).toContain("Planning");
  expect(find(".ts-col.current small").textContent).toBeTruthy();
  await click(".ts-col.current");
  await click(".ts-title");
  type(".ts-rename textarea", "New title");
  await click(".ts-rename .primary");
  expect(writes).toContainEqual({ title: "New title" });
  await click(".details-desc .section-head .btn");
  type(".desc-edit textarea", "Changed");
  await click('.ticket-sheet [aria-label="Close"]');
  expect(find(".confirm").textContent).toContain("Discard");
  await click(".confirm .btn");
  expect(find<HTMLTextAreaElement>(".desc-edit textarea").value).toBe("Changed");
  await click(".desc-edit .form-actions .primary");
  expect(writes).toContainEqual({ body: "Changed", expectedBody: "Original" });
  await click('.ticket-sheet [aria-label="Close"]');
  expect(document.activeElement === find(".phone-who .ticket-title")).toBe(true);
});

test("desktop rename saves on blur, M shows column hints, the avatar is inactive", async () => {
  await mount(1280);
  expect([...document.querySelectorAll(".details-intro button")].some((b) => b.textContent === "Rename")).toBe(false);
  await act(async () => find(".title-input").focus());
  type(".title-input", "Desktop title");
  await act(async () => find(".title-input").blur());
  expect(writes).toContainEqual({ title: "Desktop title" });
  await act(async () => { find(".panel").dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true })); });
  expect(find(".select-menu .sp-hint").textContent).toBeTruthy();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(find(".ticket-face").closest("button")).toBeNull();
});

/** The ticket as the board has it now, e.g. after an AI renamed it. */
const now = (over: Partial<Ticket>, props: object = {}) => act(async () => root.render(createElement(TicketDrawer, { profile, ticket: { ...ticket, ...over }, tickets: [ticket], onOpenTicket() {}, onClose() {}, onMove() {}, ...props } as never)));
const titleBox = () => find<HTMLTextAreaElement>(".title-input");
const titleKey = (key: string) => act(async () => { titleBox().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

test("desktop title: only clicked into, or typed and put back, leaving it saves nothing and shows the newest title", async () => {
  await mount(1280);
  for (const typed of [false, true]) {
    const title = typed ? "The AI's second title" : "The AI's title";
    const shown = titleBox().value;
    await act(async () => titleBox().focus());
    await now({ title });
    if (typed) { type(".title-input", "Mine"); type(".title-input", shown); }
    await act(async () => titleBox().blur());
    expect(writes).toEqual([]);
    expect(titleBox().value).toBe(title);
  }
});

test("desktop title: typed, his is saved though an AI renamed it meanwhile; Esc and an empty box show the newest one", async () => {
  await mount(1280);
  await act(async () => titleBox().focus());
  type(".title-input", "Mine");
  await now({ title: "The AI's title" });
  expect(titleBox().value).toBe("Mine");
  await act(async () => titleBox().blur());
  expect(writes).toEqual([{ title: "Mine" }]);
  await now({ title: "Mine" });
  await act(async () => titleBox().focus());
  type(".title-input", "Half a thou");
  await now({ title: "Newest" });
  await titleKey("Escape");
  expect(titleBox().value).toBe("Newest");
  await act(async () => titleBox().focus());
  type(".title-input", " ");
  await act(async () => titleBox().blur());
  expect(titleBox().value).toBe("Newest");
  expect(writes).toHaveLength(1);
});

test("desktop title: a failed save keeps the words, and leaving the box again tries again", async () => {
  await mount(1280);
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => { if (init?.method === "PATCH") { writes.push(JSON.parse(String(init.body))); return Response.json({ error: "Disk is full" }, { status: 500 }); } return original(url, init); }) as unknown as typeof fetch;
  try {
    await act(async () => titleBox().focus());
    type(".title-input", "Mine");
    await act(async () => titleBox().blur());
    await now({ title: "The AI's title" });
    expect(titleBox().value).toBe("Mine");
    await act(async () => titleBox().focus());
    await act(async () => titleBox().blur());
    expect(writes).toEqual([{ title: "Mine" }, { title: "Mine" }]);
  } finally {
    globalThis.fetch = original;
  }
});

test("desktop title: going to the next ticket saves typed words only", async () => {
  await mount(1280);
  const went: string[] = [];
  const nav = { next: "t_next", go: (id: string) => went.push(id) };
  const next = () => act(async () => { find(".panel").dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true })); });
  await act(async () => titleBox().focus());
  await now({ title: "The AI's title" }, { nav });
  await next();
  expect([went, writes]).toEqual([["t_next"], []]);
});

test("phone M focuses the current column and the teammate is inactive", async () => {
  await mount(390);
  find(".phone-who .ticket-title").focus();
  await act(async () => { document.querySelector(".panel")!.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true })); });
  await new Promise(requestAnimationFrame);
  expect(find(".ts-col.current")).toBeTruthy();
  expect(document.activeElement === find(".ts-col.current")).toBe(true);
  await click(".ts-col.current");
  expect(find(".ts-controls .ts-row.static").closest("button")).toBeNull();
  await click('.ticket-sheet [aria-label="Close"]');
  expect(document.activeElement === find(".phone-who .ticket-title")).toBe(true);
});

for (const width of [390, 1280]) test(`tags sit at the top of Ticket details, above Change status, at ${width}px`, async () => {
  await mount(width, () => {}, { ...ticket, tags: ["urgent", "quote"] });
  if (width < 720) await click(".phone-who .ticket-title");
  const top = find(width < 720 ? ".ts-controls .ts-tags" : ".details-intro .details-tags-top");
  expect(top.textContent).toContain("#urgent");
  expect(document.querySelectorAll(".tag-editor").length).toBe(1);
  // Under the teammate line (phone) or the title (desktop), before Change status.
  const status = find(width < 720 ? ".ts-controls .change-status" : ".details-intro .status-pill");
  if (width < 720) expect(find(".ts-controls .ts-row.static").compareDocumentPosition(top) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  if (status) expect(top.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await click('[aria-label="Remove tag urgent"]');
  expect(writes).toContainEqual({ tags: ["quote"] });
});

for (const width of [390, 1280]) test(`show one task count unless an answer is due at ${width}px`, async () => {
  await mount(width);
  const header = () => find(".head-row1").textContent!;
  expect(header()).not.toContain("task running");
  const show = async (changes: Partial<Ticket>) => {
    const current = { ...ticket, ...changes };
    await act(async () => root.render(createElement(TicketDrawer, {
      profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose() {},
    })));
  };
  const main = { main: true, familyWorking: 1, familyCard: { running: ["one"], tools: 2 } } as Partial<Ticket>;
  await show(main);
  // Phones keep the teammate in the details sheet; the header has the status words only.
  if (width === 390) expect(header()).not.toContain("@claude");
  else expect(header()).toContain("@claude");
  expect(header().match(/1 task running/g)).toHaveLength(1);
  await show({ ...main, familyCard: { ...main.familyCard!, running: ["one", "two"] } });
  expect(header()).toContain("2 tasks running");
  await show({ ...main, attention: { kind: "questions", label: "Answer 2 questions" } as Ticket["attention"] });
  expect(header()).toContain("Answer 2 questions");
  if (width === 390) expect(find(".pw-status .ticket-face")).toBeNull();
  else expect(find(".head-status .ticket-face .ticket-teammate")).toBeTruthy();
  expect(header()).not.toContain("task running");
  await click("#ticket-tab-outputs");
  expect(find("[data-jump]")).toBeNull();
  expect(find(".goal-btn")).toBeNull();
  await click(".question-link");
  expect(Number(find("[data-jump]").dataset.jump)).toBeGreaterThan(0);
  expect(find("#ticket-tab-chat").getAttribute("aria-selected")).toBe("true");
  await click("[data-jump]");
  expect(find(".question-link")).toBeNull();
  expect(header()).not.toContain("Answer 2 questions");
  expect(header()).toContain("1 task running");
});

test("phone rename guards a draft while the sheet fits the keyboard", async () => {
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 });
  Object.defineProperty(window, "visualViewport", { value: viewport, configurable: true });
  await mount(390);
  await click(".phone-who .ticket-title");
  await click(".ts-title");
  type(".ts-rename textarea", "Unsaved");
  viewport.height = 420;
  viewport.dispatchEvent(new Event("resize"));
  expect(find(".ticket-sheet").parentElement!.style.height).toBe("420px");
  await click('.ticket-sheet [aria-label="Close"]');
  expect(find(".confirm").textContent).toContain("Discard draft");
  await click(".confirm .btn");
  expect(find<HTMLTextAreaElement>(".ts-rename textarea").value).toBe("Unsaved");
  expect(writes).toEqual([]);
});

async function escapeFrom(selector: string) {
  await act(async () => {
    find(selector).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
}

test("phone: Escape in the title's edit box cancels the edit and keeps the sheet open", async () => {
  await mount(390);
  await click(".phone-who .ticket-title");
  await click(".ts-title");
  type(".ts-rename textarea", "Not this");
  await escapeFrom(".ts-rename textarea");
  expect(find(".confirm")).toBeNull();
  expect(find(".ts-rename")).toBeNull();
  expect(find(".ticket-sheet")).toBeTruthy();
  expect(find(".ts-title").textContent).toContain(ticket.title);
  expect(writes).toEqual([]);
});

test("phone header: ‹, a spinner with Running and ⋯ in one row, the title below; no finish time; the sheet has only × above the title and the teammate's activity", async () => {
  const running = { ...ticket, status: "in_progress", runStartedAt: new Date(Date.now() - 180_000).toISOString(), lastActivity: "Editing Chat.tsx",
    finishTime: { from: new Date(Date.now() - 180_000).toISOString(), by: new Date(Date.now() + 600_000).toISOString(), late: new Date(Date.now() + 900_000).toISOString(), guess: new Date(Date.now() + 999_000).toISOString() } } as unknown as Ticket;
  await mount(390, undefined, running);
  expect(find(".phone-who .ticket-face")).toBeNull();
  expect(find(".phone-who").textContent).not.toContain("@claude");
  expect([find(".head-row1 .pw-word").textContent, !!find(".pw-dot.busy"), find(".head-name .pw-status")]).toEqual(["Running", true, null]);
  // The status says it, so Chat has no dot; and nothing guesses when it is done.
  expect([find("#ticket-tab-chat .dot"), find(".panel-head progress"), find(".time-words")]).toEqual([null, null, null]);
  expect([...document.querySelectorAll(".head-row1 > .icon-btn, .head-row1 .ticket-menu-wrap > button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Back to the board", "Ticket actions"]);
  expect(find(".head-row1 .more-btn svg").getAttribute("width")).toBe("20");
  await click(".phone-who .ticket-title");
  const sheet = find(".ticket-sheet");
  expect(sheet.getAttribute("aria-label") ?? sheet.querySelector("h3")?.textContent).toContain(running.title);
  expect(sheet.textContent).not.toContain("Ticket details");
  expect([...sheet.querySelectorAll(".modal-head button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Close"]);
  expect(sheet.querySelector(".modal-head")!.compareDocumentPosition(find(".ts-title")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect([...sheet.querySelectorAll("button")].some((b) => b.textContent === "Rename")).toBe(false);
  expect(find(".ts-who").textContent).toContain("@claude");
  expect(find(".ts-who .ts-doing").textContent).toBe("Working for 3m: Editing Chat.tsx");
  // The desk strip would only say "@claude is working" again.
  expect(sheet.querySelector(".dk-strip")).toBeNull();
});

for (const width of [390, 1280]) test(`a file link in the details shows its file, not one under them, at ${width}px`, async () => {
  const before = globalThis.fetch;
  const linked = { ...ticket, body: "See `docs/plan.md` first." } as Ticket;
  globalThis.fetch = (async (url: string, init?: RequestInit) => url.endsWith("/tickets/sample") ? Response.json(linked)
    : url === "/api/mac-files/find" ? Response.json({ found: { "docs/plan.md": { root: "project", rel: "docs/plan.md", path: "/p/docs/plan.md", kind: "file", runs: false } } })
    : url.includes("/file?") ? Response.json({ path: "docs/plan.md", root: "project", dir: "/p", size: 9, tooLarge: false, content: "The plan" }) : before(url, init)) as unknown as typeof fetch;
  try {
    await mount(width, () => {}, linked);
    if (width < 720) await click(".phone-who .ticket-title");
    await act(async () => { await Bun.sleep(30); });
    await click(".details-desc .path-chip");
    await act(async () => { await Bun.sleep(30); });
    expect(find(".file-viewer").textContent).toContain("The plan");
    expect(find(".ticket-sheet")).toBeNull();
    expect(!!find(".details-desc")).toBe(width > 720);
  } finally {
    globalThis.fetch = before;
  }
});

test("phone sheet says Idle when nothing runs", async () => {
  await mount(390);
  await click(".phone-who .ticket-title");
  expect(find(".ts-who .ts-doing").textContent).toBe("Idle");
});

test("closing a hidden description asks first, then discard closes the drawer once", async () => {
  const close = mock(() => {});
  await mount(1280, close);
  await click(".details-desc .section-head .btn");
  type(".desc-edit textarea", "Keep this");
  await click('[aria-label="Close details"]');
  await click('[aria-label="Close"]');
  expect(!!find(".drawer-wrap.leaving")).toBe(false);
  expect(find(".confirm h3").textContent).toBe("Discard draft?");
  await escapeFrom(".confirm .btn");
  expect(document.activeElement === find(".desc-edit textarea")).toBe(true);
  expect(find<HTMLTextAreaElement>(".desc-edit textarea").value).toBe("Keep this");
  await act(async () => { find(".drawer-wrap").dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
  await click(".confirm .btn");
  expect(close).not.toHaveBeenCalled();
  await escapeFrom(".panel");
  await click(".confirm .danger");
  const { PANEL_LEAVE_MS } = await import("../../lib/motion");
  await new Promise(resolve => setTimeout(resolve, PANEL_LEAVE_MS + 20));
  expect(close).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([]);
});

test("editor Escape and Cancel guard the edit alone, and Cancel without a change needs no prompt", async () => {
  await mount(1280);
  await click(".details-desc .section-head .btn");
  type(".desc-edit textarea", "Keep this");
  await escapeFrom(".desc-edit textarea");
  expect(document.querySelectorAll(".confirm").length).toBe(1);
  await click(".confirm .danger");
  expect(find(".desc-edit")).toBeNull();
  expect(!!find(".drawer-wrap.leaving")).toBe(false);
  await click(".details-desc .section-head .btn");
  type(".desc-edit textarea", "Cancel this");
  await click(".desc-edit .form-actions .ghost");
  expect(find(".confirm h3").textContent).toBe("Discard draft?");
  await click(".confirm .btn");
  expect(find<HTMLTextAreaElement>(".desc-edit textarea").value).toBe("Cancel this");
  await click(".desc-edit .form-actions .ghost");
  await click(".confirm .danger");
  expect(find(".desc-edit")).toBeNull();
  await click(".details-desc .section-head .btn");
  expect(find<HTMLTextAreaElement>(".desc-edit textarea").value).toBe("Original");
  await click(".desc-edit .form-actions .ghost");
  expect(find(".desc-edit")).toBeNull();
  await click('[aria-label="Close"]');
  expect(find(".confirm")).toBeNull();
  expect(find(".drawer-wrap.leaving")).toBeTruthy();
});

test("resize during dismissal keeps one phone guard and a saved draft closes normally", async () => {
  await mount(1280);
  await click(".details-desc .section-head .btn");
  type(".desc-edit textarea", "Changed");
  await click('[aria-label="Close"]');
  await act(async () => { window.happyDOM.setViewport({ width: 390, height: 844 }); });
  await click(".confirm .btn");
  expect(find<HTMLTextAreaElement>(".ticket-sheet textarea").value).toBe("Changed");
  await escapeFrom(".desc-edit textarea");
  expect(document.querySelectorAll(".confirm").length).toBe(1);
  await click(".confirm .btn");
  await act(async () => { window.happyDOM.setViewport({ width: 1280, height: 800 }); });
  await click(".desc-edit .form-actions .primary");
  await click('[aria-label="Close"]');
  expect(!!find(".confirm")).toBe(false);
  expect(find(".drawer-wrap.leaving")).toBeTruthy();
  expect(writes).toContainEqual({ body: "Changed", expectedBody: "Original" });
});

test("Details keeps the original brief separate from links and chat memory", async () => {
  await mount(1280);
  const feature = { ...ticket, statusAt: ticket.createdAt, branch: "ck/brief" };
  await act(async () => root.render(createElement(TicketDrawer, {
    profile, ticket: feature, tickets: [feature], onOpenTicket() {}, onClose() {},
  })));
  expect(find(".brief-toggle").textContent).toContain("Original brief");
  await click(".brief-toggle");
  expect(find(".body-view").textContent).toContain("Original");
  await click(".view-details");
  expect(find(".body-view")).toBeNull();
  expect(find(".details-group").textContent).not.toContain("Tags");
  expect(find(".details-pinned .tag-editor")).toBeNull();
  expect(find(".ts-rows").textContent).toContain("Chat memory usedCheck");
  expect(find(".details-group .ticket-copy-row").textContent).toContain("Copy name");
  expect(find(".panel-details").textContent).not.toContain("Copy ID");
  expect(find(".panel-details .status-select")).toBeNull();
  await click(".view-brief");
  expect(find(".body-view").textContent).toContain("Original");
});

test("Ultracode is the board's only: no per-ticket row in the menu or under the actions, even with a saved value", async () => {
  await mount(1280);
  const show = async (fields: Partial<Ticket>) => {
    const current = { ...ticket, ultracode: false, ...fields };
    await act(async () => root.render(createElement(TicketDrawer, {
      profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose() {},
    })));
  };
  await show({});
  expect(find(".ticket-footer").textContent).not.toContain("Ultracode");
  await click(".more-btn");
  expect(find(".ticket-menu").textContent).not.toMatch(/Ultracode|Browsers|Spending cap|Pin to top|Report a bug/);
  await show({ ultracode: true });
  expect(find(".ticket-menu").textContent).not.toContain("Ultracode");
  expect(find(".ticket-footer").textContent).not.toContain("Ultracode");
});

for (const [status, action] of [["backlog", "Refine"], ["in_progress", "Stop"], ["review", "Mark done"]] as const) {
  test(`phone keeps ${action} available without a Status row`, async () => {
    await mount(390);
    const current = { ...ticket, status };
    await act(async () => root.render(createElement(TicketDrawer, {
      profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose() {},
    })));
    await click(".phone-who .ticket-title");
    expect(find(".ticket-footer").textContent).toContain(action);
    expect(find(".ticket-footer").closest(".ts-body")).toBeNull();
  });
}

for (const width of [390, 1280]) {
  test(`a ticket resting at the usage limit offers no Mark done at ${width}: it goes on by itself`, async () => {
    await mount(width);
    const current = { ...ticket, status: "review", outcome: "limit", limit: { auto: true, at: "", message: "", resetAt: null } } as unknown as Ticket;
    await act(async () => root.render(createElement(TicketDrawer, {
      profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose() {},
    })));
    expect([...document.querySelectorAll("button")].map((b) => b.textContent!).filter((x) => x.startsWith("Mark done"))).toEqual([]);
  });
}

test("phone questions and Stop all confirmation stay reachable in the phone sheet", async () => {
  await mount(390);
  const current = { ...ticket, main: true, familyCard: { running: ["task"], tools: 1 },
    attention: { kind: "questions", label: "Answer 1 question" } } as Ticket;
  await act(async () => root.render(createElement(TicketDrawer, {
    profile, ticket: current, tickets: [current], onOpenTicket() {}, onClose() {},
  })));
  expect(find(".question-link").textContent).toBe("Answer 1 question");
  expect(find(".pw-status .ticket-face")).toBeNull();
  await click(".phone-who .ticket-title");
  expect(find(".ticket-footer .goal-btn")).toBeNull();
  await click(".ticket-footer .danger");
  expect(find(".confirm").textContent).toContain("Stop all");
  await click(".confirm .btn");
  expect(writes).toEqual([]);
});

const reply: Ticket = { ...ticket, id: "reply", desk: { who: "claude", state: "need" },
  attention: { kind: "reply", label: "New reply", since: ticket.createdAt } };

test("phone keeps ordinary replies in the header and the desk in details", async () => {
  await mount(390, undefined, reply);
  expect(find(".pw-word").textContent).toBe("New reply");
  expect(document.querySelectorAll(".dk-strip")).toHaveLength(0);
  await click(".phone-who .ticket-title");
  expect(find(".ticket-sheet .dk-strip").textContent).toContain("@claude answered");
});

test("desktop says a reply once, in the header, like the phone", async () => {
  await mount(1280, undefined, reply);
  expect(find(".panel-head").textContent).toContain("New reply");
  expect(document.querySelectorAll(".dk-strip")).toHaveLength(0);
});

test("a failure still appears above phone chat even with reply attention", async () => {
  await mount(390, undefined, { ...reply, outcome: "failed", error: "Stopped" });
  expect(find(".dk-strip").textContent).toContain("Stopped");
});

for (const width of [390, 1280]) {
  test(`Escape cancels Rewind before closing the ticket at ${width}px`, async () => {
    const { UserMessage } = await import("../chat/MessageActions");
    const apply = mock(async (): Promise<never> => { throw new Error("Unexpected rewind"); });
    chat = <UserMessage text="Hello" off={null} onError={message => { throw new Error(message); }}
      rewind={{ later: 1, preview: async () => ({ blocked: null, files: null, filesReason: "no-history" }), apply, onDone() {} }}>
      Hello
    </UserMessage>;
    await mount(width);
    if (width === 390) await click(".me-more");
    const trigger = '[aria-label="Rewind to before this message"]';
    await click(trigger);
    expect(onlyBaseLayers()).toBe(true);
    await escapeFrom(width === 390 ? ".rewind-confirm .primary" : ".rewind-confirm");
    expect(!!find(".drawer-wrap.leaving")).toBe(false);
    expect(find(".rewind-confirm")).toBeNull();
    expect(document.activeElement === find(trigger)).toBe(true);
    expect(apply).not.toHaveBeenCalled();
    await escapeFrom(trigger);
    expect(find(".drawer-wrap.leaving")).toBeTruthy();
  });
}

async function newDraft(close: () => void, submit: () => Promise<void>, key = "first") {
  const { NewTicketDialog } = await import("../board/NewTicketDialog");
  await act(async () => root.render(createElement(NewTicketDialog, {
    key, slug: profile.slug, mates: { default: "a".repeat(32), teammates: [{
      name: "a".repeat(32), botId: "a".repeat(32), handle: "pip", label: "Pip", does: "", face: null, aiOf: null,
      runsOn: { ai: "claude", aiName: "Claude", model: null, effort: null, modelLabel: null },
      scope: "global", gallery: null, canWork: true, isDefault: true, why: null, restsTill: null,
    }] }, onClose: close, onCreate: submit, onSetup() {}, onAddMate() {},
  })));
}

test("pending creation locks the submitted draft and ignores Close", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  let closes = 0;
  await newDraft(() => closes++, () => new Promise(() => {}));
  type("#new-ticket-title", "First");
  await click(".new-ticket-actions .ghost");
  await click('.new-ticket-modal [aria-label="Close"]');
  expect(closes).toBe(0);
  expect(find<HTMLInputElement>("#new-ticket-title").readOnly).toBe(true);
  expect(find<HTMLTextAreaElement>("#new-ticket-note").readOnly).toBe(true);
});

test("a late creation cannot close a replacement draft", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  let finish!: () => void;
  let closes = 0;
  const close = () => closes++;
  // App owns the board update and navigation after creation.
  await newDraft(close, async (_input?: unknown, signal?: AbortSignal) => {
    await new Promise<void>(resolve => { finish = resolve; });
    if (!signal?.aborted) close();
  });
  type("#new-ticket-title", "First");
  await click(".new-ticket-actions .ghost");
  await newDraft(close, async () => {}, "second");
  type("#new-ticket-note", "Separate draft");
  await act(async () => finish());
  expect(closes).toBe(0);
  expect(find<HTMLTextAreaElement>("#new-ticket-note").value).toBe("Separate draft");
});

test("pending description saves once and displays only the confirmed body", async () => {
  await mount(1280);
  await click(".details-desc .section-head .btn");
  const original = globalThis.fetch;
  let finish!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => { finish = resolve; });
  globalThis.fetch = (async (url, init) => {
    if (init?.method !== "PATCH") return original(url, init);
    writes.push([url, JSON.parse(String(init.body))]);
    return reply;
  }) as typeof fetch;
  try {
    type(".desc-edit textarea", "Submitted");
    await click(".desc-edit .primary");
    await click(".desc-edit .primary");
    expect(writes).toEqual([["/api/profiles/sample/tickets/sample", { body: "Submitted", expectedBody: "Original" }]]);
    expect(find<HTMLTextAreaElement>(".desc-edit textarea").readOnly).toBe(true);
    await act(async () => finish(Response.json({ ...ticket, body: "Confirmed" })));
    expect(find(".body-view").textContent).toContain("Confirmed");
  } finally {
    globalThis.fetch = original;
  }
});

test("the initial drawer read cannot replace an active edit", async () => {
  const original = globalThis.fetch;
  let finish!: (response: Response) => void;
  const reply = new Promise<Response>(resolve => { finish = resolve; });
  let first = true;
  globalThis.fetch = (async (url, init) => {
    if (first && String(url).endsWith("/tickets/sample")) {
      first = false;
      return reply;
    }
    return original(url, init);
  }) as typeof fetch;
  try {
    await mount(1280);
    await click(".details-desc .section-head .btn");
    type(".desc-edit textarea", "My edit");
    await act(async () => finish(Response.json(ticket)));
    expect(find<HTMLTextAreaElement>(".desc-edit textarea").value).toBe("My edit");
  } finally {
    globalThis.fetch = original;
  }
});

test("a lost create reply retains the draft and waits for an explicit retry", async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const submit = mock(async () => { throw new Error("Lost reply."); });
  await newDraft(() => {}, submit);
  type("#new-ticket-title", "Title");
  type("#new-ticket-note", "Details");
  await click(".new-ticket-actions .ghost");
  expect(submit).toHaveBeenCalledTimes(1);
  expect(find(".form-error").textContent).toBe("This may not have been saved. Try again is safe: it won't be made twice.");
  const note = find<HTMLTextAreaElement>("#new-ticket-note");
  expect(document.activeElement === note).toBe(true);
  expect(note.readOnly).toBe(false);
  expect(find<HTMLInputElement>("#new-ticket-title").value).toBe("Title");
  expect(note.value).toBe("Details");
  await click(".new-ticket-actions .ghost");
  expect(submit).toHaveBeenCalledTimes(2);
});

for (const width of [390, 1280]) {
  test(`Change status dismisses or closes Planning without starting work at ${width}px`, async () => {
    const phone = width === 390;
    await mount(width);
    if (phone) await click(".phone-who .ticket-title");
    const trigger = phone ? ".ticket-sheet .ts-row[aria-expanded]" : ".details-intro .select-trigger";
    expect(find(trigger)?.textContent).toContain("Change status");
    expect(find(trigger).textContent).toContain("Planning");
    await click(trigger);
    expect(find(trigger).getAttribute("aria-expanded")).toBe("true");
    await click(trigger);
    expect(find(trigger).getAttribute("aria-expanded")).toBe("false");
    expect(writes).toEqual([]);
    await click(trigger);
    await click(phone ? ".ts-col.sp-col-done" : ".status-pill-menu .sp-col-done");
    // The board's own move, which has the message with Undo (onePress.dom.test.tsx).
    expect(moves.splice(0)).toEqual(["done"]);
    expect(writes).toEqual([]);
  });
}

test("Current steps uses the same side spacing as the Brief tabs", async () => {
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  expect(css.match(/\.dk-steps \{([^}]*)\}/)?.[1]).toContain("padding-inline: var(--sp-5)");
});

// Round 32: the ticket says its model where he looks.
const runsOn = { model: "sonnet", effort: "high" } as Partial<Ticket>;
const openDetails = async (width: number, changes: Partial<Ticket> = {}) => {
  await mount(width, undefined, { ...ticket, ...changes } as Ticket);
  if (width < 720) await click(".phone-who .ticket-title");
};
for (const width of [390, 1280]) {
  test(`the ticket's model is in its details; a tap opens Switch teammate and closing gives the keyboard back, at ${width}px`, async () => {
    await openDetails(width, runsOn);
    const model = find(".model-link");
    expect(model.textContent).toMatch(width < 720 ? /^Sonnet [\d.]+ · high$/ : /^ModelSonnet [\d.]+ · high$/);
    expect(model.getAttribute("aria-label")).toMatch(/^Model: Sonnet [\d.]+ · high$/);
    // Phone: on the teammate's line, before what it does now. Desktop: above Change status.
    const after = find(width < 720 ? ".ts-who .ts-doing" : ".details-intro .status-pill");
    expect(model.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(!!find(".model-used")).toBe(false);
    expect(find(".ts-who b")?.closest("button") ?? null).toBe(null);
    await click(".model-link");
    expect(find(".run-sheet")).toBeTruthy();
    await click('.run-sheet [aria-label="Close"]');
    expect(!!find(".run-sheet")).toBe(false);
    expect(document.activeElement === find(".model-link")).toBe(true);
    // He learned it in the ⋯ menu: the entry stays.
    await click(".head-row1 .more-btn");
    expect(find(".ticket-menu").textContent).toContain("Teammate and model");
  });

  test(`the last reply's model is named only when it was another one, at ${width}px`, async () => {
    await openDetails(width, { ...runsOn, lastModel: `claude-sonnet-${aliasVersion("sonnet")!.replace(".", "-")}-20250929` });
    expect(!!find(".model-used")).toBe(false);
    await act(async () => root.render(createElement(TicketDrawer, { profile, ticket: { ...ticket, ...runsOn, lastModel: "claude-opus-4-1-20250805" } as Ticket, tickets: [], onOpenTicket() {}, onClose() {} })));
    expect(find(".model-used").textContent).toBe("Last run used Opus 4.1");
  });

  test(`nobody at the desk: no model, at ${width}px`, async () => {
    await openDetails(width, { ...runsOn, lastModel: "claude-opus-4-1", desk: { who: null, state: "empty" } as unknown as Ticket["desk"] });
    expect(find(width < 720 ? ".ts-who" : ".details-intro")).toBeTruthy();
    expect(!!find(".model-link")).toBe(false);
    expect(!!find(".model-used")).toBe(false);
  });

  test(`a ticket on Tracking doesn't say it is your turn, at ${width}px`, async () => {
    await openDetails(width, { status: "review", tracking: { on: true, since: ticket.createdAt } });
    expect(document.body.textContent).not.toContain("Your turn: answer, check or unblock");
  });

  test(`Chat memory and Context wait for the ticket's first chat, at ${width}px`, async () => {
    await openDetails(width, { status: "backlog", sessionStarted: false, runCount: 0 });
    await click(".view-details");
    expect(find(".details-pinned").textContent).not.toContain("Chat memory used");
    // Nothing to show under "Chat and work": an empty box, which the styles hide with its heading.
    expect(document.querySelectorAll(".details-pinned .details-group")[1].childNodes.length).toBe(0);
    await click(".head-row1 .more-btn");
    expect([...document.querySelectorAll(".ticket-menu .menu-item")].some((b) => b.textContent!.startsWith("Context"))).toBe(false);
  });
}

test("phone: no Status fold; the note and Done check stand as plain lines, only when there is one", async () => {
  await openDetails(390, { status: "in_progress" });
  expect(!!find(".status-fold")).toBe(false);
  expect(find(".ticket-status").childElementCount).toBe(0);
  act(() => root.unmount());
  document.body.innerHTML = "";
  window.happyDOM.setViewport({ width: 390, height: 844 });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const noted = { ...ticket, status: "review", runNote: "Built the form; next: the phone" } as Ticket;
  await act(async () => root.render(createElement(TicketDrawer, { profile: { ...profile, doneCheck: "bun test" }, ticket: noted, tickets: [noted], onOpenTicket() {}, onClose() {} })));
  await click(".phone-who .ticket-title");
  expect([...document.querySelectorAll(".ticket-status .field-key")].map((k) => k.textContent)).toEqual(["Note", "Done check"]);
  expect(find(".ticket-status").textContent).toContain("Built the form; next: the phone");
  expect(!!find(".ticket-status .field-help")).toBe(false);
});

test("phone: a waiting task keeps the line that says who starts it", async () => {
  await openDetails(390, { status: "backlog", tool: true, parentId: "main", planKey: "a", mainTicket: { id: "main", title: "Shop", plan: "running" } } as unknown as Partial<Ticket>);
  expect(find(".ticket-status .field-help").textContent).toMatch(/main ticket (starts it when its turn comes|can start it too)/);
});

// Back from every page of the menu goes to where the page was opened from, else to the board (then exitGuard.ts takes over).
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openAlert } = await import("../features/helper/push");
const { App } = await import("./App");

const get = (s: string) => document.querySelector<HTMLElement>(s);
const all = (s: string) => [...document.querySelectorAll<HTMLElement>(s)];
const button = (words: string, on = "button, [role=menuitem], [role=option]") => all(on).find((b) => b.textContent?.trim().startsWith(words) || b.getAttribute("aria-label")?.startsWith(words));
const press = (key: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const page = () => get(".routine-page") ? get(".routine-page .segmented [aria-pressed=true]")?.textContent ?? "detail" : get(".settings-page") ? "Settings" : get(".phone-inbox") ? "Inbox"
  : get(".team-page") ? get(".team-page")!.getAttribute("aria-label") : get(".connections-page") ? "Connections" : get(".board") ? "Board" : null;
const at = (name: string) => wait(() => page() === name, 5000, `the page ${name}, not ${page()}`);
const back = async () => { history.back(); await settled(30); };
/** Opens a page as a person does: the phone's Menu, or G then a letter. The phone has Automations only behind its tab and in links. */
const go = async (key: string, name: string) => {
  if (window.innerWidth > 720) { press("g"); press(key); }
  else if (key === "a") window.dispatchEvent(new CustomEvent("ckanban:open-automations", { detail: {} }));
  else {
    button("Menu", ".phone-nav button")!.click();
    (await wait(() => button(name === "Settings" ? "Board settings" : name, ".phone-menu .sheet-item"))).click();
  }
  await at(name);
};

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
/** The boards' folders are missing. */
let gone = false;
const loop = { id: "l_1", name: "Watcher", enabled: true, state: "ok", problems: [], everyMinutes: 5, lastCheckedAt: null, lastError: null, service: "Mail", script: "", passes: [], passViews: [],
  lastItems: [], lastFound: 0, instructions: "", column: "backlog", askClaude: { on: false } };
beforeEach(() => {
  history.pushState(null, "", "#/east");
  const day = new Date().toISOString();
  const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: day, updatedAt: day, body: "" };
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}`, ...(gone ? { pathExists: false } : {}) })));
    if (/\/loops$/.test(url.pathname)) return Response.json({ rows: [loop], detail: loop, total: 1, offset: 0 });
    if (url.pathname === "/api/passes") return Response.json({ passes: [] });
    if (url.searchParams.has("teamDefaults")) return Response.json({ shared: {}, board: { slug: "east", name: "east", path: "/east" }, small: null });
    if (url.pathname === "/api/tickets") return Response.json([]);
    if (url.pathname.endsWith("/huddle-templates")) return Response.json([]);
    if (url.pathname.endsWith("/teammates")) return Response.json({ coreAgent: "pip", coreRevision: 1, boardOverride: null, default: "pip", legacyOwners: [], jobs: [],
      teammates: [{ name: "pip", handle: "pip", label: "Pip", prompt: "Check the draft", shared: true, scope: "global", canWork: true, isDefault: true, runsOn: { ai: "claude", aiName: "Claude" }, counts: { desks: 0, visiting: 0, meetings: 0, tasks: 0, needsYou: 0 } }] });
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [ticket], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
const start = async (width: number) => {
  window.happyDOM.setInnerWidth(width);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card, .card"));
};
afterEach(() => {
  gone = false;
  root.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
});

test("phone: live meetings open first, Team again shows teammates and Back returns to Schedules", async () => {
  const fetchBoard = globalThis.fetch;
  globalThis.fetch = (async (path: string) => new URL(path, location.href).pathname.endsWith("/huddles")
    ? Response.json([{ id: "h_one", hostTicket: "t_one", status: "live", participants: [], createdAt: new Date().toISOString() }])
    : fetchBoard(path)) as typeof fetch;
  await start(390);
  await go("s", "Schedules");
  const menu = get(".phone-nav button:last-child")!;
  expect(menu.getAttribute("aria-label")).toBe("Menu, 1 huddle live");
  expect(menu.querySelector(".pn-dot")).toBeTruthy();
  menu.click();
  const team = await wait(() => button("Team", ".menu-tiles button"));
  expect(team.textContent).toContain("1 huddle live");
  team.click();
  await at("Team");
  const selected = () => get(".tp-tabs [aria-selected=true]")?.textContent;
  await wait(() => selected()?.startsWith("Squads"));
  await go("t", "Team");
  await wait(() => selected() === "Teammates");
  await back();
  expect(page()).toBe("Schedules");
});

for (const width of [390, 1280]) {
  test(`${width}: Back leaves Schedules, Automations, Board settings and Inbox for the board`, async () => {
    await start(width);
    const depth = history.length;
    for (const [key, name] of [["s", "Schedules"], ["a", "Automations"], [",", "Settings"]]) {
      await go(key, name);
      await back();
      expect(page()).toBe("Board");
    }
    width === 390 ? button("Inbox", ".phone-nav button")!.click() : press("i");
    await at("Inbox");
    await back();
    expect([page(), location.hash]).toEqual(["Board", "#/east"]);
    expect(history.length).toBeLessThanOrEqual(depth + 1);
  });

  test(`${width}: switching the two tabs adds no step, and Back returns to the page they were opened from`, async () => {
    await start(width);
    await go("d", "Dreaming");
    await go("m", "Memory");
    await go("s", "Schedules");
    const depth = history.length;
    button("Automations", ".segmented button")!.click();
    await at("Automations");
    button("Schedules", ".segmented button")!.click();
    await at("Schedules");
    expect(history.length).toBe(depth);
    await back();
    expect(page()).toBe("Memory");
    await back();
    expect(page()).toBe("Dreaming");
    await back();
    expect(page()).toBe("Board");
  });

  test(`${width}: Board settings opens Team on this board, Back returns, and both ask about unsaved edits`, async () => {
    await start(width);
    await go(",", "Settings");
    const change = () => wait(() => button("Change in Team"));
    const name = await wait(() => all(".bset-form input").find((i) => (i as HTMLInputElement).value === "east")) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "east 2");
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await settled(20);
    (await change()).click();
    await wait(() => get("[role=dialog], [role=alertdialog]")?.textContent?.includes("Discard changes?"));
    expect(page()).toBe("Settings");
    button("Discard", "[role=dialog] button, [role=alertdialog] button")!.click();
    await at("Team");
    await wait(() => get(".bset-scope .select-value")?.textContent === "This board");
    expect(get(".tp-tabs [aria-selected=true]")?.textContent).toBe("Defaults");
    await back();
    await at("Settings");
    // The dropped edit is gone, and the next Back leaves for the board.
    await wait(() => all(".bset-form input").some((i) => (i as HTMLInputElement).value === "east"));
    await back();
    expect(page()).toBe("Board");
    // Opened any other way, Defaults shows all boards.
    if (width === 390) await go("t", "Team");
    else press("t");
    await at("Team");
    button("Defaults", ".tp-tabs button")!.click();
    await wait(() => get(".bset-scope .select-value")?.textContent === "All boards");
  });

  test(`${width}: the missing folder's banner opens Board settings`, async () => {
    gone = true;
    await start(width);
    (await wait(() => button("Choose the folder"))).click();
    await at("Settings");
    expect(button("Choose the folder")).toBeUndefined();
    await back();
    expect(page()).toBe("Board");
  });

  test(`${width}: a ticket is opened again when Schedules was opened from it`, async () => {
    await start(width);
    location.hash = "#/east/t_one";
    await wait(() => get("aside.panel"));
    window.dispatchEvent(new CustomEvent("ckanban:open-automations", { detail: {} }));
    await wait(() => page() === "Automations" && !get("aside.panel"));
    await back();
    await wait(() => get("aside.panel") && location.hash === "#/east/t_one");
    expect(get(".routine-page")).toBeNull();
  });
}

test("phone: the open automation closes first, also when a link opened the page on it", async () => {
  await start(390);
  await go("a", "Automations");
  (await wait(() => get(".routine-item"))).click();
  await at("detail");
  await back();
  expect(page()).toBe("Automations");
  await back();
  expect(page()).toBe("Board");
  window.dispatchEvent(new CustomEvent("ckanban:open-automations", { detail: { loopId: "l_1" } }));
  await at("detail");
  await back();
  expect(page()).toBe("Automations");
  await back();
  expect(page()).toBe("Board");
});

test("desktop: another board picked on Schedules is still the board after Back", async () => {
  await start(1280);
  await go("s", "Schedules");
  get(".profile-select .select-trigger")!.click();
  (await wait(() => all('[role="option"]').find((o) => o.querySelector(".profile-name")?.textContent === "west"))).click();
  await wait(() => location.hash === "#/west");
  expect(page()).toBe("Schedules");
  await back();
  expect([page(), location.hash, get(".profile-select .select-value")?.textContent]).toEqual(["Board", "#/west", "west"]);
});

test("a reload on a page starts on the board with no dead step left", async () => {
  // What the page left in the address bar's history: the board, then the page's own step.
  history.replaceState({ under: true }, "", "#/east");
  history.pushState({ under: true, ckLayers: ["l9"] }, "", "#/east");
  await start(390);
  await settled(30);
  expect(history.state).toEqual({ under: true });
  await go("a", "Automations");
  (await wait(() => get(".routine-item"))).click();
  await at("detail");
  await back();
  expect(page()).toBe("Automations");
  await back();
  expect(page()).toBe("Board");
});

for (const width of [390, 1280]) {
  test(`${width}: an alert's link to an automation opens it, and Back leads to the board`, async () => {
    const shown = width === 390 ? "detail" : "Automations";
    const leave = async () => {
      await at(shown);
      await wait(() => all(".routine-page h2").some((h) => h.textContent === "Watcher"));
      await back();
      if (width === 390) { expect(page()).toBe("Automations"); await back(); }
      expect([page(), location.hash]).toEqual(["Board", "#/east"]);
    };
    // The link starts the app.
    history.replaceState(null, "", "#/east?automation=l_1");
    root = createRoot(document.body.appendChild(document.createElement("div")));
    window.happyDOM.setInnerWidth(width);
    root.render(createElement(App));
    await leave();
    // The link reaches an open board.
    location.hash = "#/east?automation=l_1";
    await leave();
  });
}

/** The Automations page with a new name typed for its automation, and a message alert tapped over it. */
const alertOverEdit = async (width: number) => {
  await start(width);
  await go("a", "Automations");
  // On a phone the list comes first.
  if (width === 390) (await wait(() => button("Watcher"))).click();
  (await wait(() => button("Edit"))).click();
  const name = (await wait(() => get(".auto-name"))) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Oven");
  name.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(30);
  openAlert("#/~messages/m_1");
  await settled(60);
  expect(location.hash).toBe("#/~messages/m_1");
  expect(get(".messages-page")).toBeNull();
  expect((get(".auto-name") as HTMLInputElement).value).toBe("Oven");
};
/** Presses a button of the question on top. */
const answer = async (words: string) => { button(words, "[role=alertdialog] button")!.click(); await settled(30); };

for (const width of [390, 1280]) {
  test(`${width}: a message alert over an edited automation keeps the edit and asks; Discard shows the alert`, async () => {
    await alertOverEdit(width);
    expect(document.body.textContent).toContain("Discard changes?");
    await answer("Cancel");
    expect((get(".auto-name") as HTMLInputElement).value).toBe("Oven");
    await back();
    expect(location.hash).toBe("#/east");
    expect((get(".auto-name") as HTMLInputElement).value).toBe("Oven");
    openAlert("#/~messages/m_1");
    await settled(60);
    await answer("Discard");
    expect(get(".auto-name")).toBeNull();
    expect(get(".messages-page")).toBeTruthy();
    await back();
    expect(page()).toBe("Automations");
  });
}

const teamTab = async (name: string) => (await wait(() => button(name, ".tp-tabs button"))).click();
const openSquads = async (width: number) => {
  await start(width);
  if (width === 390) await go("t", "Team");
  else press("t");
  await teamTab("Squads");
  await wait(() => get(".tp-squads"));
};
const shiftN = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "N", shiftKey: true, bubbles: true, cancelable: true }));
const addingMate = () => button("Add a teammate", "[role=dialog] h2, [role=dialog] h3");

for (const width of [390, 1280]) test(`${width}: one New squad button, consumed once even when returning to Squads`, async () => {
  await openSquads(width);
  const buttons = all(".team-page button").filter(b => b.textContent?.includes("New squad"));
  expect(buttons).toHaveLength(1);
  expect(!!buttons[0].closest(".tp-top")).toBe(width > 720);
  expect(!!get(".tp-top [aria-label='Add teammate']")).toBe(false);
  buttons[0].click();
  await wait(() => get(".tt-edit"));
  expect(button("New squad", ".team-page button")).toBeUndefined();
  expect(addingMate()).toBeUndefined();
  await teamTab("Teammates");
  await wait(() => !get(".tt-edit"));
  await teamTab("Squads");
  await settled(30);
  expect(get(".tt-edit")).toBeNull();
  expect(button("New squad", ".team-page button")).toBeDefined();
});

test("Squads uses huddle throughout", async () => {
  await openSquads(1280);
  expect(get(".team-page")!.textContent).not.toMatch(/meeting/i);
  expect(get(".tp-meetings")!.getAttribute("aria-label")).toBe("Huddles");
});

test("Shift+N opens a squad once and preserves typed text", async () => {
  await openSquads(1280);
  shiftN();
  await wait(() => get(".tt-edit, [role=dialog]"));
  const field = get(".tt-edit input") as HTMLInputElement;
  expect(field).toBeTruthy();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "studio");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.blur();
  await settled(25);
  shiftN();
  await settled(25);
  expect((get(".tt-edit input") as HTMLInputElement).value).toBe("studio");
  expect(get("[role=dialog]")).toBeNull();
});

test("Add teammate command still adds a teammate on Squads without advertising Shift+N", async () => {
  await openSquads(1280);
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
  const row = await wait(() => button("Add teammate…", ".cmdbar-item"));
  expect(row.querySelectorAll(".cmdbar-keys")).toHaveLength(0);
  row.click();
  await wait(addingMate);
});

test("Shift+N on Teammates adds a teammate", async () => {
  await openSquads(1280);
  await teamTab("Teammates");
  await wait(() => get(".tp-card"));
  shiftN();
  await wait(addingMate);
});

for (const place of ["Defaults", "a teammate"]) test(`Shift+N on ${place} adds a teammate`, async () => {
  await openSquads(1280);
  await teamTab(place === "Defaults" ? place : "Teammates");
  if (place === "a teammate") {
    (await wait(() => get(".tp-card"))).click();
    await wait(() => get(".tp-back"));
    expect(!!get(".tp-top")).toBe(false);
  } else await wait(() => get(".tp-top [aria-label='Add teammate']"));
  shiftN();
  await wait(addingMate);
});

test("phone: a single header Back follows a detail, asks about edits and returns to Inbox", async () => {
  await start(390);
  button("Inbox", ".phone-nav button")!.click();
  await at("Inbox");
  await go("a", "Automations");
  (await wait(() => button("Watcher"))).click();
  await wait(() => get(".phone-page-bar")?.textContent?.includes("Watcher"));
  const up = () => {
    expect(all("button[aria-label^=Back]")).toHaveLength(1);
    get(".phone-page-bar [aria-label=Back]")!.click();
  };
  up();
  await at("Automations");
  await back();
  await at("Inbox");
  await go(",", "Settings");
  const field = await wait(() => all(".bset-form input").find(i => (i as HTMLInputElement).value === "east"));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "east 2");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settled(30);
  up();
  await wait(() => get("[role=alertdialog]"));
  await answer("Cancel");
  expect((field as HTMLInputElement).value).toBe("east 2");
  up();
  await wait(() => get("[role=alertdialog]"));
  await answer("Discard");
  await at("Inbox");
});

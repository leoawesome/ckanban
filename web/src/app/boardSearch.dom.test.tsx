import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

/** Opens the top bar's ⋯ menu and picks an item (Connections, Snippets and the rest live there on computers). */
async function menuPick(label: string) {
  document.querySelector<HTMLButtonElement>('.silver-header .header-menu .more-btn')!.click();
  for (let i = 0; i < 100 && ![...document.querySelectorAll(".menu-item")].some((b) => b.textContent?.includes(label)); i++) await Bun.sleep(10);
  [...document.querySelectorAll<HTMLButtonElement>(".menu-item")].find((b) => b.querySelector(".menu-label")?.textContent === label)!.click();
}

test("Done search keeps partial results and retries without reporting a false zero", async () => {
  const at = new Date().toISOString();
  const local = { id: "t_one", title: "Opal", status: "backlog", tags: ["gem"], createdAt: at, updatedAt: at, body: "" };
  const quartz = { ...local, id: "t_91", title: "Quartz finished", status: "done" };
  const page = (tickets: typeof local[]) => Response.json({ tickets, doneTotal: 150 });
  const requests: { url: URL; reply: (response: Response) => void }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map(slug => ({ slug, name: slug, path: "/" + slug })));
    if (url.searchParams.get("scope") === "open") return Response.json([]);
    if (url.searchParams.get("scope") === "search") return new Promise<Response>(reply => requests.push({ url, reply }));
    if (url.pathname.endsWith("/tickets")) return page([local]);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
    expect(ready()).toBe(true);
  };
  const has = (s: string) => document.body.textContent!.includes(s);
  const retry = () => document.querySelector<HTMLButtonElement>('button[aria-label="Retry Done search"]');
  try {
    root.render(createElement(App));
    await wait(() => has("Opal"));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "/" }));
    await wait(() => document.activeElement === document.querySelector(".search input"));
    const input = document.querySelector<HTMLInputElement>(".search input")!;
    const type = (value: string) => {
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("Quartz");
    await wait(() => requests.length === 1);
    requests[0].reply(new Response("", { status: 503 }));
    await Bun.sleep(30);
    expect(has("No matching tickets")).toBe(false);
    expect(has("0 of 1")).toBe(false);
    expect(has("Couldn’t search Done")).toBe(true);
    retry()!.click();
    await wait(() => requests.length === 2);
    expect(has("Searching Done")).toBe(true);
    expect(document.activeElement === input).toBe(true);
    requests[1].reply(page([quartz]));
    await wait(() => has("Quartz finished"));
    type("Missing");
    await wait(() => requests.length === 3);
    requests[2].reply(page([]));
    await wait(() => has("No matching tickets"));
    expect(has("0 of 2")).toBe(true);
    type("#gem");
    await wait(() => requests.length === 4);
    expect(requests[3].url.searchParams.get("tags")).toBe("gem");
    requests[3].reply(new Response("", { status: 503 }));
    await wait(() => !!retry());
    expect(has("Opal") && has("Quartz finished")).toBe(true);
    type("Opal #gem");
    await wait(() => requests.length === 5);
    expect(requests[4].url.searchParams.get("q")).toBe("opal");
    expect(requests[4].url.searchParams.get("tags")).toBe("gem");
    type("");
    await wait(() => !has("Searching Done"));
    requests[4].reply(new Response("", { status: 503 }));
    await Bun.sleep(30);
    expect(retry()).toBeNull();

    type("Quartz");
    await wait(() => requests.length === 6);
    location.hash = "#/west";
    window.dispatchEvent(new Event("hashchange"));
    await wait(() => requests.length === 7);
    expect(requests[6].url.pathname).toContain("/west/");
    requests[6].reply(page([]));
    await wait(() => has("No matching tickets"));
    requests[5].reply(page([quartz]));
    await Bun.sleep(30);
    expect(has("Quartz finished")).toBe(false);
    expect(has("No matching tickets")).toBe(true);
    document.querySelector<HTMLButtonElement>('[aria-label="Schedules"]')!.click();
    const tab = () => document.querySelector('.routine-page > header .segmented [aria-pressed="true"]')?.textContent;
    const dockOn = () => document.querySelector('.dock [aria-label="Schedules"]')?.getAttribute("aria-current");
    await wait(() => tab() === "Schedules");
    const lit = dockOn();
    expect(lit).toBeTruthy();
    document.querySelectorAll<HTMLButtonElement>('.routine-page > header .segmented button').forEach((b) => { if (b.textContent === "Automations") b.click(); });
    await wait(() => tab() === "Automations");
    expect(dockOn()).toBe(lit!);
    await menuPick("Connections");
    await wait(() => !!document.querySelector(".cx-modal"));
    expect(document.querySelector(".app-col .cx-modal")).toBeTruthy();
    expect(document.querySelector(".routine-page")).toBeNull();
    document.querySelector<HTMLButtonElement>('.dock-board')!.click();
    await wait(() => !!document.querySelector(".search input") && !document.querySelector(".routine-page"));
    window.happyDOM.setInnerWidth(390);
    await wait(() => !!document.querySelector(".phone-nav"));
    document.querySelector<HTMLButtonElement>(".board-search-btn")!.click();
    await wait(() => !!document.querySelector(".silver-header.searching"));
    expect(document.querySelector(".silver-header .phone-only.topbar-icon") === null).toBe(true);
    // All boards opens the command bar, where the windows the Menu doesn't list are found by name.
    [...document.querySelectorAll<HTMLButtonElement>(".silver-header button")].find((b) => b.textContent === "All boards")!.click();
    await wait(() => !!document.querySelector(".cmdbar"));
    const actions = [...document.querySelectorAll(".cmdbar [role=option]")].map((o) => o.textContent ?? "");
    for (const name of ["Browsers", "Devices", "Snippets", "Automations", "Phone access", "Choose floating chats", "Keyboard shortcuts"])
      expect(actions.some((a) => a.startsWith(name))).toBe(true);
  } finally {
    window.happyDOM.setInnerWidth(1280);
    root.unmount();
    globalThis.fetch = original;
  }
});

test("Connections stays available before the first board is created", async () => {
  window.happyDOM.setInnerWidth(1280);
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => new URL(path, location.href).pathname === "/api/profiles"
    ? Response.json([]) : new Promise(() => {})) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    for (let i = 0; i < 100 && !document.body.textContent?.includes("No boards yet"); i++) await Bun.sleep(10);
    expect(document.body.textContent).toContain("No boards yet");
    await menuPick("Connections");
    await Bun.sleep(20);
    expect(!!document.querySelector(".app-col .cx-modal")).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("phone chat Back keeps the current routine and list position", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const p = new URL(path, location.href).pathname;
    if (p === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (p === "/api/tickets") return Response.json([]);
    if (p.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (p.endsWith("/teammates")) return Response.json({ teammates: [{ name: "sam", runsOn: { ai: "claude" } }] });
    if (p === "/api/floating-ais") return Response.json({ ais: [{ id: "teammate:sam", name: "Sam", kind: "claude", floating: true }] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const find = async (selector: string) => {
    for (let i = 0; i < 100 && !document.querySelector(selector); i++) await Bun.sleep(10);
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) throw Error(selector);
    return el;
  };
  try {
    root.render(createElement(App));
    (await find('[aria-label="Schedules"]')).click();
    const list = await find(".routine-list");
    window.happyDOM.setInnerWidth(390);
    await find(".phone-nav");
    list.scrollTop = 250;
    // The faces float over the board only: from Schedules a chat opens from the top bar search.
    (await find('[aria-label="Search tickets and actions"]')).click();
    const chat = () => [...document.querySelectorAll<HTMLElement>(".cmdbar [role=option]")].find((b) => b.textContent?.startsWith("Chat with "));
    for (let i = 0; i < 100 && !chat(); i++) await Bun.sleep(10);
    chat()!.click();
    (await find('.ask-route [aria-label="Back to Schedules"]')).click();
    await find(".app:not(.ask-route)");
    expect(document.querySelector(".routine-list")?.scrollTop).toBe(250);
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

test("phone: the faces float over the board only, a face opens its chat, and Inbox sits in the bottom bar", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const p = new URL(path, location.href).pathname;
    if (p === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (p.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (p.endsWith("/teammates")) return Response.json({ teammates: [{ name: "sam", runsOn: { ai: "claude" } }] });
    if (p === "/api/floating-ais") return Response.json({ ais: [{ id: "teammate:sam", name: "Sam", kind: "claude", floating: true }] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const find = async (selector: string) => {
    for (let i = 0; i < 100 && !document.querySelector(selector); i++) await Bun.sleep(10);
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) throw Error(selector);
    return el;
  };
  const gone = async (selector: string) => {
    for (let i = 0; i < 100 && document.querySelector(selector); i++) await Bun.sleep(10);
    expect(document.querySelector(selector)).toBeNull();
  };
  try {
    window.happyDOM.setInnerWidth(390);
    root.render(createElement(App));
    await find(".phone-nav");
    expect([...document.querySelectorAll(".phone-nav .pn-label")].map((l) => l.textContent)).toEqual(["Board", "Inbox", "Team", "Menu"]);
    expect(document.querySelector('.silver-header [aria-label^="Inbox"]')).toBeNull();
    (await find('.ai-fab[data-ai="teammate:sam"]')).click();
    await find(".app.ask-route");
    await gone(".ai-fab");
    (await find(".pn-item:first-child")).click();
    await find('.ai-fab[data-ai="teammate:sam"]');
    (await find(".pn-item:nth-child(2)")).click();
    await find(".phone-inbox");
    await gone(".ai-fab");
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

test("the dock names activity and failures, the ⋯ menu flags Connections, and Team shows once on phones", async () => {
  window.happyDOM.setInnerWidth(1280);
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (url.pathname.endsWith("/learned")) return Response.json({ newCount: 3 });
    if (url.pathname.endsWith("/schedules")) return Response.json({ total: 2, checkin: true, enabled: 2, failures: 1 });
    if (url.pathname === "/api/mcp") return Response.json({ servers: [{ attention: true }] });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const find = async (selector: string) => {
    for (let i = 0; i < 100 && !document.querySelector(selector); i++) await Bun.sleep(10);
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) throw Error(selector);
    return el;
  };
  try {
    root.render(createElement(App));
    expect((await find('.dock [aria-label="Schedules, 1 schedule had an error on the last run"] .dock-badge')).textContent).toBe("1");
    await find('.dock [aria-label="Memory, 3 new lessons"]');
    document.querySelector<HTMLButtonElement>('.silver-header .header-menu .more-btn')!.click();
    expect((await find(".menu-item .need-chip")).textContent).toBe("1 to fix");
    expect([...document.querySelectorAll(".header-menu-list :is(.menu-label, .theme-picker-label)")].map((l) => l.textContent))
      .toEqual(["Snippets", "Connections", "Phone access", "Notifications", "Keyboard shortcuts", "Report a bug", "Theme"]);
    window.happyDOM.setInnerWidth(390);
    const team = await find(".pn-item:nth-child(3)");
    expect([team.textContent, team.getAttribute("aria-label")]).toEqual(["Team", null]);
    expect(document.querySelector(".pn-item:last-child")?.getAttribute("aria-label")).toBe("Menu, 1 connection needs attention, 1 schedule failed and 3 new lessons");
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

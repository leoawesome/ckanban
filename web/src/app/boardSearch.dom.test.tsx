import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { find, settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
let events: { onmessage?: (m: { data: string }) => void };
Object.assign(globalThis, { EventSource: class {
  onmessage = undefined;
  constructor() { events = this; }
  addEventListener() {}
  close() {}
} });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

// These calls share one queue across mounts. An unanswered request from an earlier
// board would keep the Memory badge's count from ever reaching this test's fetch.
function background(path: string) {
  const { pathname } = new URL(path, location.href);
  if (pathname === "/api/providers" || pathname.endsWith("/huddle-presets")) return Response.json([]);
  if (pathname.endsWith("/learned")) return Response.json({ newCount: 0 });
  return new Promise<Response>(() => {});
}

/** Opens the top bar's ⋯ menu and picks an item (Connections, Snippets and the rest live there on computers). */
async function menuPick(label: string) {
  document.querySelector<HTMLButtonElement>('.silver-header .header-menu .more-btn')!.click();
  await until(() => [...document.querySelectorAll(".menu-item")].some((b) => b.textContent?.includes(label)), undefined, `the menu item ${label}`);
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
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = until;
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
    requests[0].reply(Response.json({ error: "Unavailable" }, { status: 503 }));
    await settled(30);
    expect(has("No tickets here match")).toBe(false);
    expect(has("0 tickets match")).toBe(false);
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
    await wait(() => has("No tickets here match"));
    expect(has("0 tickets match")).toBe(true);
    type("#gem");
    await wait(() => requests.length === 4);
    expect(requests[3].url.searchParams.get("tags")).toBe("gem");
    requests[3].reply(Response.json({ error: "Unavailable" }, { status: 503 }));
    await wait(() => !!retry());
    expect(has("Opal") && has("Quartz finished")).toBe(true);
    type("Opal #gem");
    await wait(() => requests.length === 5);
    expect(requests[4].url.searchParams.get("q")).toBe("opal");
    expect(requests[4].url.searchParams.get("tags")).toBe("gem");
    type("");
    await wait(() => !has("Searching Done"));
    requests[4].reply(Response.json({ error: "Unavailable" }, { status: 503 }));
    await settled(30);
    expect(retry()).toBeNull();

    type("Quartz");
    await wait(() => requests.length === 6);
    location.hash = "#/west";
    window.dispatchEvent(new Event("hashchange"));
    await wait(() => requests.length === 7);
    expect(requests[6].url.pathname).toContain("/west/");
    requests[6].reply(page([]));
    await wait(() => has("No tickets here match"));
    requests[5].reply(page([quartz]));
    await settled(30);
    expect(has("Quartz finished")).toBe(false);
    expect(has("No tickets here match")).toBe(true);
    document.querySelector<HTMLButtonElement>('[aria-label="Schedules"]')!.click();
    const tab = () => document.querySelector('.routine-page > header .segmented [aria-pressed="true"]')?.textContent;
    const railOn = () => document.querySelector('.rail [aria-label="Schedules"]')?.getAttribute("aria-current");
    await wait(() => tab() === "Schedules");
    const lit = railOn();
    expect(lit).toBeTruthy();
    document.querySelectorAll<HTMLButtonElement>('.routine-page > header .segmented button').forEach((b) => { if (b.textContent === "Automations") b.click(); });
    await wait(() => tab() === "Automations");
    expect(railOn()).toBe(lit!);
    await menuPick("Connections");
    await wait(() => !!document.querySelector(".cx-modal"));
    expect(document.querySelector(".app-col .cx-modal")).toBeTruthy();
    expect(document.querySelector(".routine-page")).toBeNull();
    document.querySelector<HTMLButtonElement>('.rail-board')!.click();
    await wait(() => !!document.querySelector(".search input") && !document.querySelector(".routine-page"));
    window.happyDOM.setInnerWidth(390);
    await wait(() => !!document.querySelector(".phone-nav"));
    document.querySelector<HTMLButtonElement>(".board-search-btn")!.click();
    await wait(() => !!document.querySelector(".silver-header.searching"));
    expect(document.querySelector(".silver-header .phone-only.topbar-icon") === null).toBe(true);
    document.querySelector<HTMLButtonElement>(".search-clear")?.click();
    await wait(() => !document.querySelector<HTMLInputElement>(".search input")!.value);
    // With nothing typed, All boards opens the command bar, where the windows the Menu doesn't list are found by name.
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

/** The board with these open tickets; `server` answers the Done search. `search` types into the board's search. */
async function searchedBoard(width: number, open: object[], server: (q: string) => object[], run: (search: (text: string) => Promise<void>) => Promise<void>, chats?: (q: string, limit: number) => Response) {
  const original = globalThis.fetch;
  window.happyDOM.setInnerWidth(width);
  location.hash = "#/east";
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/east" }]);
    if (url.pathname === "/api/tickets") return Response.json([]);
    if (url.pathname.endsWith("/tickets")) {
      const tickets = url.searchParams.get("scope") === "search" ? server(url.searchParams.get("q") ?? "") : open;
      return Response.json({ tickets, doneTotal: 150 });
    }
    if (chats && url.pathname === "/api/chat-search") return chats(url.searchParams.get("q")!, Number(url.searchParams.get("limit")));
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    await find(".sortable-card");
    if (width < 720) (await find(".board-search-btn")).click();
    const input = await find(".search input") as HTMLInputElement;
    await run(async (text) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await until(() => document.body.textContent!.includes("Searching Done"));
      await until(() => !document.body.textContent!.includes("Searching Done"));
      await settled(300);
    });
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
}
const at = "2026-12-01T00:00:00.000Z";
const ticket = (id: string, x: object = {}) => ({ id, title: id, body: "", status: "review", order: 1, createdAt: at, updatedAt: at, ...x });
const cardsIn = (column: string) => [...document.querySelectorAll<HTMLElement>(`.column.col-${column} .sortable-card`)].map((c) => c.dataset.ticket);

test("search by ID: a running ticket is found, before pinned cards that only mention it, and part of an ID matches", async () => {
  const open = [
    ticket("t_20261201_aaaa", { title: "Mentions", body: "see t_20261223_291p", status: "in_progress", pinnedAt: at }),
    ticket("t_20261223_291p", { title: "Loop", status: "in_progress", running: true, order: 9 }),
    ticket("t_20261201_bbbb", { title: "Other", status: "in_progress" }),
    ticket("t_20261224_qqqq", { title: "Waiting", status: "ready", order: 1, body: "t_20261224_wwww" }),
    ticket("t_20261224_wwww", { title: "Last in line", status: "ready", order: 2 }),
  ];
  await searchedBoard(1280, open, () => [], async (search) => {
    await search("  T_20261223_291P ");
    expect(cardsIn("in_progress")).toEqual(["t_20261223_291p", "t_20261201_aaaa"]);
    // Part of an ID keeps the board's order: only the exact one moves up.
    await search("291p");
    expect(cardsIn("in_progress")).toEqual(["t_20261201_aaaa", "t_20261223_291p"]);
    // A queued one comes first too, and still says its real place in the queue.
    await search("t_20261224_wwww");
    expect(cardsIn("in_progress")).toEqual(["t_20261224_wwww", "t_20261224_qqqq"]);
    expect(document.querySelector('[data-ticket="t_20261224_wwww"]')!.textContent).toContain("Queued · #2");
    await search("t_20261223_zzzz");
    expect(document.querySelector(".sortable-card")).toBeNull();
    expect(document.body.textContent).toContain("No tickets here match “t_20261223_zzzz”");
  });
});

test("search by ID: a task without a card shows its main ticket first, named by the task", async () => {
  const open = [
    ticket("t_20261201_cccc", { title: "Mentions", body: "t_20261223_task", pinnedAt: at }),
    ticket("t_20261201_main", { title: "Feature", body: "plan: t_20261223_task", main: true, order: 9 }),
    ticket("t_20261223_task", { title: "Hidden step", tool: true, partOf: "t_20261201_main", status: "in_progress" }),
  ];
  await searchedBoard(1280, open, () => [], async (search) => {
    await search("t_20261223_task");
    expect(cardsIn("review")).toEqual(["t_20261201_main", "t_20261201_cccc"]);
    expect(document.querySelector('[data-ticket="t_20261201_main"]')!.textContent).toContain("Hidden step");
  });
});

test("search by ID on a phone: an older finished ticket opens the Done tile, though an open card mentions it", async () => {
  const old = ticket("t_20260101_oldd", { title: "Shipped long ago", status: "done", order: 9 });
  const done = ticket("t_20260601_dddd", { title: "Newer", body: "t_20260101_oldd", status: "done" });
  await searchedBoard(390, [ticket("t_20261201_eeee", { title: "Mentions", body: "t_20260101_oldd" })], () => [done, old], async (search) => {
    await search("t_20260101_oldd");
    expect(cardsIn("review")).toEqual(["t_20261201_eeee"]);
    expect(cardsIn("done")).toEqual(["t_20260101_oldd", "t_20260601_dddd"]);
  });
});

const chatLine = () => document.querySelector<HTMLButtonElement>(".chat-line");
const found = (total: number, indexing = false) => Response.json({ total, indexing, hits: total ? [{ board: "east", ticketId: "t_1", title: "Order boxes", snippet: "Ask Rosa", uuid: "u", at, who: "you" }] : [] });

for (const width of [1280, 390]) test(`chats have the typed word: one line says how many and opens the command bar with it (${width}px)`, async () => {
  const asked: string[] = [];
  let indexing = true;
  await searchedBoard(width, [ticket("t_20261201_aaaa", { title: "Boxes", tags: ["shop"] })], () => [], async (search) => {
    await search("Rosa #shop");
    expect(chatLine()!.textContent).toBe("2 chat messages on all boards");
    // Asked once for the words as typed, without the tag.
    expect(asked).toEqual(["Rosa"]);
    chatLine()!.click();
    const input = await find(".cmdbar input") as HTMLInputElement;
    expect(input.value).toBe("Rosa");
    await until(() => document.querySelector(".cmdbar")!.textContent!.includes("Order boxes"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    await until(() => !document.querySelector(".cmdbar"));
    // Opened by its key it starts empty again.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
    expect((await find(".cmdbar input") as HTMLInputElement).value).toBe("");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
    await until(() => !document.querySelector(".cmdbar"));
    // No chat has it either, or the chat search fails: the way to every board.
    await search("nobody");
    expect(chatLine()!.textContent).toBe("Search all boards");
    await search("broken");
    expect(chatLine()!.textContent).toBe("Search all boards");
    const before = asked.length;
    await search("R");
    expect(asked.length).toBe(before);
    // Older chats still being read: it says so, asks again, and shows the count once they are read.
    await search("later");
    expect(document.body.textContent).toContain("Still reading older chats");
    indexing = false;
    await until(() => chatLine()?.textContent === "1 chat message on all boards", 5000);
    expect(document.body.textContent).not.toContain("till reading older chats");
  }, (q) => {
    asked.push(q);
    return q === "Rosa" ? found(2) : q === "later" ? found(indexing ? 0 : 1, indexing) : q === "broken" ? Response.json({ error: "Unavailable" }, { status: 503 }) : found(0);
  });
}, 15000);

const foundRow = () => document.querySelector(".none-found")?.textContent ?? null;
const rowButtons = () => [...document.querySelector(".none-found")!.parentElement!.querySelectorAll("button")].map((b) => b.textContent);

for (const width of [1280, 390]) test(`nothing found: the tiles fold and one row says it, with one way on (${width}px)`, async () => {
  const clear = width < 720 ? ["Clear search"] : [];
  await searchedBoard(width, [ticket("t_20261201_aaaa", { title: "Boxes", tags: ["shop"] })], () => [], async (search) => {
    await search("bloom");
    expect([foundRow(), rowButtons()]).toEqual(["No tickets here match “bloom”", ["15 chat messages on all boards", ...clear]]);
    expect(document.querySelector(".column:not(.no-match)")).toBeNull();
    expect(document.querySelector(".column-body")).toBeNull();
    // Told once: the row's words are not in a live region, the count is.
    expect(document.querySelector(".none-found")!.closest("[role=status]")).toBeNull();
    expect([...document.querySelectorAll("[role=status]")].filter((e) => e.textContent === "0 tickets match")).toHaveLength(1);
    // A tag beside the word can be what hides it.
    await search("bloom #shop");
    expect(foundRow()).toBe("No tickets here match “bloom” with this filter");
    // A typing mistake: the search over all boards forgives it.
    await search("Boxse");
    expect([foundRow(), rowButtons()]).toEqual(["No tickets here match “Boxse”", ["Search all boards", ...clear]]);
    document.querySelector<HTMLButtonElement>(".none-found ~ * button")!.click();
    const input = await find(".cmdbar input") as HTMLInputElement;
    expect(input.value).toBe("Boxse");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
    await until(() => !document.querySelector(".cmdbar"));
    // Only a tag: no words to look for elsewhere.
    await search("#garden");
    expect([foundRow(), rowButtons()]).toEqual(["No tickets match this filter", width < 720 ? ["Clear filters"] : []]);
    // A match: no row, its tile open, and the chat line still says where its messages are.
    await search("Boxes");
    if (width < 720) expect(document.querySelector(".col-filter-bar button")?.textContent).toBe("Clear search");
    expect([foundRow(), cardsIn("review"), chatLine()!.textContent]).toEqual([null, ["t_20261201_aaaa"], "1 chat message on all boards"]);
    if (width < 720) {
      await search("bloom");
      [...document.querySelectorAll<HTMLButtonElement>(".app-col button")].find((b) => b.textContent === "Clear search")!.click();
      await until(() => cardsIn("review").length === 1 && !foundRow());
      expect(document.querySelector<HTMLInputElement>(".search input")!.value).toBe("");
    }
  }, (q) => found(q === "bloom" ? 15 : q === "Boxes" ? 1 : 0));
}, 15000);

test("phone: All boards keeps the typed words", async () => {
  await searchedBoard(390, [ticket("t_20261201_aaaa", { title: "Boxes" })], () => [], async (search) => {
    await search("Rosa");
    [...document.querySelectorAll<HTMLButtonElement>(".silver-header button")].find((b) => b.textContent === "All boards")!.click();
    expect((await find(".cmdbar input") as HTMLInputElement).value).toBe("Rosa");
  }, () => found(0));
});

test("Connections stays available before the first board is created", async () => {
  window.happyDOM.setInnerWidth(1280);
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => new URL(path, location.href).pathname === "/api/profiles"
    ? Response.json([]) : background(path)) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    await until(() => document.body.textContent?.includes("No boards yet"));
    expect(document.body.textContent).toContain("No boards yet");
    await menuPick("Connections");
    await settled(20);
    expect(!!document.querySelector(".app-col .cx-modal")).toBe(true);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("phone chat Back keeps the current routine and list position", async () => {
  history.replaceState(null, "", "#/west");
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const p = new URL(path, location.href).pathname;
    if (p === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (p === "/api/tickets") return Response.json([]);
    if (p.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (p.endsWith("/teammates")) return Response.json({ teammates: [{ name: "sam", runsOn: { ai: "claude" } }] });
    if (p === "/api/floating-ais") return Response.json({ ais: [{ id: "teammate:sam", name: "Sam", kind: "claude", floating: true }] });
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    (await find('[aria-label="Schedules"]')).click();
    const list = await find(".routine-list");
    window.happyDOM.setInnerWidth(390);
    await find(".phone-nav");
    list.scrollTop = 250;
    // Schedules keeps the command shortcut without a second search button.
    expect(document.querySelector('[aria-label="Search tickets and actions"]')).toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
    const chat = () => [...document.querySelectorAll<HTMLElement>(".cmdbar [role=option]")].find((b) => b.textContent?.startsWith("Chat with "));
    (await until(chat, undefined, "a Chat with row in the command bar")).click();
    (await find('.ask-route [aria-label="Back to Schedules"]')).click();
    await find(".app:not(.ask-route)");
    expect(document.querySelector(".routine-list")?.scrollTop).toBe(250);
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

for (const on of [false, true]) test(`phone: Chat page ${on ? "on" : "off"} routes quick reply news`, async () => {
  history.replaceState(null, "", "#/west");
  const original = globalThis.fetch;
  const state = Promise.withResolvers<Response>();
  globalThis.fetch = (async (path: string) => {
    const p = new URL(path, location.href).pathname;
    if (p === "/api/chat-page") return state.promise;
    if (p === "/api/tickets") return Response.json([]);
    if (p.endsWith("/teammates")) return Response.json({ teammates: [{ name: "sam", runsOn: { ai: "claude" } }] });
    if (p === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (p.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (p === "/api/floating-ais") return Response.json({ ais: [{ id: "teammate:sam", teammate: "sam", name: "Sam", kind: "claude", floating: true }] });
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    window.happyDOM.setInnerWidth(390);
    root.render(createElement(App));
    const menu = await find(".pn-item:last-child");
    menu.click();
    await find(".phone-menu");
    expect(names(".phone-menu .sheet-label")).not.toContain("Quick chats");
    state.resolve(Response.json({ on, home: "west", chats: [], fresh: 0 }));
    if (!on) {
      await until(() => names(".phone-menu .sheet-label").includes("Quick chats"));
      return;
    }
    await until(() => names(".pn-label").includes("Chat"));
    expect(names(".phone-menu .sheet-label")).not.toContain("Quick chats");
    (await find(".sheet-close")).click();
    for (const running of [true, false]) events.onmessage!({ data: JSON.stringify({
      type: "chat.updated", profile: "west", id: "q1", chat: { id: "q1", face: "teammate:sam", running },
    }) });
    const search = async () => {
      (await find(".board-search-btn")).click();
      (await until(() => [...document.querySelectorAll<HTMLButtonElement>(".silver-header button")].find(b => b.textContent === "All boards"))).click();
      return until(() => [...document.querySelectorAll<HTMLElement>(".cmdbar [role=option]")].find(b => b.textContent?.startsWith("Chat with Sam")));
    };
    const row = await search();
    expect(row.textContent).toContain("new reply");
    expect(document.querySelector(".pn-item:last-child .pn-dot")).toBeNull();
    row.click();
    await find(".app.ask-route");
    history.back();
    await find(".board-search-btn");
    expect((await search()).textContent).not.toContain("new reply");
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

test("phone: Team is available from Menu with Chat alone", async () => {
  history.replaceState(null, "", "#/~chat");
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const p = new URL(path, location.href).pathname;
    if (p === "/api/profiles") return Response.json([]);
    if (p === "/api/chat-page") return Response.json({ on: true, home: "west", chats: [], fresh: 0 });
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    window.happyDOM.setInnerWidth(390);
    root.render(createElement(App));
    await find(".chat-page");
    (await find(".pn-item:last-child")).click();
    const tile = await find(".menu-tiles button");
    expect(tile.textContent).toBe("Team");
    tile.click();
    await find('.team-page[aria-label="Team"]');
    history.back();
    await find(".chat-page");
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

test("phone: Quick chats marks a reply in Menu, opens without floating faces and returns to Inbox", async () => {
  history.replaceState(null, "", "#/west");
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const p = new URL(path, location.href).pathname;
    if (p === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (p.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (p === "/api/chat-page") return Response.json({ on: false, chats: [], fresh: 0 });
    if (p.endsWith("/teammates")) return Response.json({ teammates: [{ name: "sam", runsOn: { ai: "claude" } }] });
    if (p === "/api/floating-ais") return Response.json({ ais: [{ id: "teammate:sam", name: "Sam", kind: "claude", floating: true }] });
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const gone = async (selector: string) => {
    await until(() => !document.querySelector(selector), undefined, `${selector} to go`);
  };
  try {
    window.happyDOM.setInnerWidth(390);
    root.render(createElement(App));
    await find(".phone-nav");
    expect([...document.querySelectorAll(".phone-nav .pn-label")].map((l) => l.textContent)).toEqual(["Board", "Inbox", "Menu"]);
    expect(document.querySelector('.silver-header [aria-label^="Inbox"]')).toBeNull();
    expect(document.querySelector(".ai-stack")).toBeNull();
    (await find(".board-search-btn")).click();
    await find(".silver-header.searching");
    await gone(".ai-fab");
    [...document.querySelectorAll<HTMLButtonElement>(".board-search-done")].find((b) => b.textContent === "Done")!.click();
    await gone(".silver-header.searching");
    (await find(".pn-item:nth-child(2)")).click();
    await find(".phone-inbox");
    for (const running of [true, false]) events.onmessage!({ data: JSON.stringify({
      type: "chat.updated", profile: "west", id: "q1", chat: { id: "q1", face: "teammate:sam", running },
    }) });
    const menu = await find('.pn-item[aria-label*="new reply in Quick chats"]');
    expect(menu.querySelector(".pn-dot")).not.toBeNull();
    menu.click();
    const quick = await find(".phone-menu .sheet-item:has(.pn-dot)");
    expect(quick.textContent).toContain("Quick chats");
    quick.click();
    (await find(".ai-menu-row:has(.pn-dot)")).click();
    await find(".app.ask-route");
    await gone(".pn-item[aria-label*='new reply in Quick chats']");
    history.back();
    await find(".phone-inbox");
    await gone(".ai-fab");
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

test("the icon column names activity and failures, the ⋯ menu flags Connections, and Team shows once on phones", async () => {
  history.replaceState(null, "", "#/west");
  window.happyDOM.setInnerWidth(1280);
  const original = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "west", name: "West", path: "/west" }]);
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (url.pathname.endsWith("/learned")) return Response.json({ newCount: 3 });
    if (url.pathname.endsWith("/schedules")) return Response.json({ total: 2, checkin: true, enabled: 2, failures: 1 });
    if (url.pathname === "/api/mcp") return Response.json({ servers: [{ attention: true }] });
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    expect((await find('.rail [aria-label="Schedules, 1 schedule had an error on the last run"] .rail-badge')).textContent).toBe("1");
    await find('.rail [aria-label="Memory, 3 new lessons"]');
    document.querySelector<HTMLButtonElement>('.silver-header .header-menu .more-btn')!.click();
    expect((await find(".menu-item .need-chip")).textContent).toBe("1 to fix");
    // Each key is a badge of its own, after the chip, so the row can stay on one line.
    const row = document.querySelector(".menu-item:has(.need-chip)")!;
    expect([...row.children].map((c) => c.className)).toEqual(["menu-icon", "menu-label", "need-chip", "menu-keys"]);
    expect([...row.querySelectorAll(".menu-keys > *")].map((k) => [k.tagName, k.textContent!.trim()])).toEqual([["KBD", "G"], ["SPAN", "then"], ["KBD", "C"]]);
    expect([...document.querySelectorAll(".header-menu-list :is(.menu-label, .theme-picker-label)")].map((l) => l.textContent))
      .toEqual(["Snippets", "Sent messages", "Connections", "Phone access", "Notifications", "Keyboard shortcuts", "Report a bug", "Theme"]);
    window.happyDOM.setInnerWidth(390);
    (await find(".pn-item:last-child")).click();
    await find(".menu-tiles");
    expect(names(".menu-tiles .sheet-label")[0]).toBe("Team");
    expect(document.querySelector(".pn-item:last-child")?.getAttribute("aria-label")).toBe("Menu, 1 connection needs attention, 1 schedule failed and 3 new lessons");
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
});

const names = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent!.trim());
const listed = () => names(".search-box .tag-option");
const chips = () => names(".search .search-tag");
const press = (el: Element, key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

/** East: a loaded card tagged ui and one tagged post; 147 finished cards tagged post and 2 poster on the server only. */
async function taggedBoard(width: number, run: (box: HTMLInputElement, type: (text: string) => Promise<void>, asked: URLSearchParams[]) => Promise<void>, old = false) {
  const original = globalThis.fetch;
  window.happyDOM.setInnerWidth(width);
  location.hash = "#/east";
  const asked: URLSearchParams[] = [];
  const open = [ticket("t_menu", { tags: ["ui"], order: 1 }), ticket("t_post", { tags: ["post"], order: 2 })];
  const done = [...Array.from({ length: 146 }, (_, i) => ticket(`t_p${i}`, { status: "done", tags: ["post"], order: i })), ...["a", "b"].map((x) => ticket(`t_q${x}`, { status: "done", tags: ["poster"], order: 200 }))];
  const tags = [{ name: "post", count: 147 }, { name: "poster", count: 2 }, { name: "ui", count: 1 }];
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/east" }]);
    if (url.pathname === "/api/tickets") return Response.json([]);
    if (url.pathname.endsWith("/tickets")) {
      const p = url.searchParams;
      if (p.get("scope") !== "search") return Response.json({ tickets: open, doneTotal: 148, ...(old ? {} : { tags }) });
      asked.push(p);
      const wanted = (p.get("tags") ?? "").split(",");
      const found = done.filter((t: any) => t.tags.some((g: string) => wanted.includes(g)));
      const from = Number(p.get("skip") ?? 0);
      return Response.json({ tickets: found.slice(from, from + 100), doneTotal: 148, ...(old ? {} : { tags, matched: found.length }) });
    }
    return background(path);
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  try {
    root.render(createElement(App));
    await find(".sortable-card");
    if (width < 720) (await find(".board-search-btn")).click();
    const box = await find(".search input") as HTMLInputElement;
    box.focus();
    await run(box, async (text) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await settled(400);
    }, asked);
  } finally {
    root.unmount();
    window.happyDOM.setInnerWidth(1280);
    globalThis.fetch = original;
  }
}

for (const width of [1280, 390]) test(`# lists all the board's tags with their counts, and one is picked (${width}px)`, async () => {
  await taggedBoard(width, async (box, type, asked) => {
    await type("#");
    expect(listed()).toEqual(["post147", "poster2", "ui1"]);
    // Half a tag: the list narrows and the board, Done's search too, shows the tags that start with it.
    await type("kitchen #po");
    expect(listed()).toEqual(["post147", "poster2"]);
    expect(asked.at(-1)!.get("tags")).toBe("post,poster");
    await type("#po");
    expect(cardsIn("review")).toEqual(["t_post"]);
    // Esc closes the list, then clears the search.
    press(box, "Escape");
    await until(() => !listed().length);
    expect(box.value).toBe("#po");
    press(box, "Escape");
    await until(() => box.value === "");
    // Arrows and Enter; a tap.
    await type("#po");
    press(box, "ArrowDown");
    await until(() => document.querySelector(".search-box .tag-option.on")!.textContent === "poster2");
    press(box, "Enter");
    await until(() => chips().length === 1);
    expect([chips(), box.value, listed()]).toEqual([["#poster"], "", []]);
    await type("cake #u");
    document.querySelector<HTMLButtonElement>(".search-box .tag-option")!.click();
    await until(() => chips().length === 2);
    expect(box.value).toBe("cake ");
  });
});

test("the number beside a tag is the number of cards picking it shows, and all of them load", async () => {
  await taggedBoard(1280, async (_box, type, asked) => {
    await type("#post");
    // One open card and 146 finished ones: 100 came, the rest are counted.
    const count = () => document.querySelector(".col-done .tile-count")!.textContent;
    expect([cardsIn("review").length, count()]).toEqual([1, "146"]);
    // Done is folded to its newest few: "See all" opens it.
    expect(document.querySelector(".tile-more")!.textContent).toBe("See all 146");
    document.querySelector<HTMLButtonElement>(".tile-more")!.click();
    (await find(".done-more .show-all")).click();
    await until(() => !document.querySelector(".done-more"));
    expect(asked.at(-1)!.get("skip")).toBe("100");
    expect(count()).toBe("146");
    expect(document.body.textContent).toContain("147 tickets match");
  });
});

test("an older server without the list: the loaded cards' tags", async () => {
  await taggedBoard(1280, async (_box, type) => {
    await type("#");
    expect(listed()).toEqual(["post1", "ui1"]);
  }, true);
});

test("a click on a card's tag shows only that tag on a computer; on a phone the tag is plain", async () => {
  await taggedBoard(1280, async (_box, type) => {
    await type("t_ #ui");
    const tag = document.querySelector<HTMLButtonElement>('[data-ticket="t_menu"] button.tag-chip')!;
    tag.click();
    await until(() => chips().length === 1);
    expect([chips(), cardsIn("review"), location.hash]).toEqual([["#ui"], ["t_menu"], "#/east"]);
    document.querySelector<HTMLElement>('[data-ticket="t_menu"] .card')!.click();
    await until(() => location.hash.includes("t_menu"));
  });
  await taggedBoard(390, async () => {
    expect(document.querySelector('[data-ticket="t_menu"] .tag-chip')!.tagName).toBe("SPAN");
  });
});

test("All boards with only a tag typed opens an empty command bar, not one that finds nothing", async () => {
  await taggedBoard(390, async (_box, type) => {
    await type("#menu");
    [...document.querySelectorAll<HTMLButtonElement>(".silver-header button")].find((b) => b.textContent === "All boards")!.click();
    const input = await find(".cmdbar input") as HTMLInputElement;
    expect(input.value).toBe("");
    expect(document.querySelector(".cmdbar")!.textContent).not.toContain("Nothing matches");
  });
});

for (const [width, words, tags] of [[1280, "page wedding", ""], [390, "page wedding", ""], [1280, "page wedding #shop", "shop"]] as const)
  test(`words${tags && " and a tag"}: Done counts all 120 matches and loads the rest, no card twice (${width}px)`, async () => {
    const original = globalThis.fetch;
    window.happyDOM.setInnerWidth(width);
    location.hash = "#/east";
    const card = (i: number, x: object = {}) => ticket(`t_w${i}`, { title: `Wedding page ${i}`, status: "done", tags: ["shop"], order: i, ...x });
    const done = Array.from({ length: 120 }, (_, i) => card(i));
    // On the board already: an open match, a finished one far down the list and one that doesn't match.
    const open = [ticket("t_open", { title: "Wedding page", tags: ["shop"] }), done[115], card(900, { title: "Tea" })];
    const asked: URLSearchParams[] = [];
    globalThis.fetch = (async (path: string) => {
      const url = new URL(path, location.href), p = url.searchParams;
      if (url.pathname === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/east" }]);
      if (url.pathname === "/api/tickets") return Response.json([]);
      if (!url.pathname.endsWith("/tickets")) return background(path);
      if (p.get("scope") !== "search") return Response.json({ tickets: open, doneTotal: 121 });
      asked.push(p);
      const from = Number(p.get("skip") ?? 0);
      // The first page brings a card out of its turn, as it does for a hidden task.
      return Response.json({ tickets: [...done.slice(from, from + 100), ...(from ? [] : [done[110]])], doneTotal: 121, matched: 120 });
    }) as unknown as typeof fetch;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    try {
      root.render(createElement(App));
      await find(".sortable-card");
      if (width < 720) (await find(".board-search-btn")).click();
      const box = await find(".search input") as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, words);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      await until(() => asked.length === 1 && document.body.textContent!.includes("121 tickets match"), 3000);
      const tile = () => document.querySelector(".col-done .tile-count, .col-done.tile-count")!.textContent;
      expect(tile()).toBe("120");
      (width < 720 ? await find(".bento-mini.col-done") : await find(".tile-more")).click();
      (await find(".done-more .show-all")).click();
      await until(() => !document.querySelector(".done-more"));
      expect(asked.map((p) => [p.get("q"), p.get("tags") ?? "", p.get("skip")])).toEqual([["page wedding", tags, null], ["page wedding", tags, "100"]]);
      expect(tile()).toBe("120");
      expect(document.body.textContent).toContain("121 tickets match");
      const ids = cardsIn("done");
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      root.unmount();
      window.happyDOM.setInnerWidth(1280);
      globalThis.fetch = original;
    }
  });

test("the board behind More messages does not keep polling the shorter search", async () => {
  const asked: number[] = [];
  await searchedBoard(1280, [ticket("t_20261201_aaaa")], () => [], async search => {
    await search("pistachio");
    chatLine()!.click();
    const more = await until(() => [...document.querySelectorAll<HTMLElement>(".cmdbar-item")].find(x => x.textContent === "More messages"));
    await until(() => !document.querySelector(".cmdbar")?.textContent?.includes("Searching…"));
    more.click();
    await until(() => document.querySelector(".cmdbar")?.textContent?.includes("Pistachio 9"));
    await until(() => !document.querySelector(".cmdbar")?.textContent?.includes("still reading"), 6000);
    expect(asked).toEqual([8, 8, 50, 50]);
  }, (_, limit) => {
    asked.push(limit);
    const hits = Array.from({ length: Math.min(limit, 10) }, (_, i) => ({
      board: "east", ticketId: "t_" + i, title: "Pistachio " + i, snippet: "pistachio", uuid: "u" + i, at, who: "you",
    }));
    return Response.json({ total: 10, hits, indexing: asked.filter(n => n === 50).length < 2 });
  });
}, 12000);

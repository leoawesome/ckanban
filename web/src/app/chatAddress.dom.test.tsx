// The Chat page's address: a reload, a typed address, Back and Forward keep the teammate and the ticket beside the chat.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until } from "../lib/pageWait";

const wait = <T,>(read: () => T | null | undefined | false, ms = 5000, what?: string) => until(read, ms, what);

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
// Browsers say hashchange only when a step lands on another address, never for the page's own push and replace; happy-dom
// says it every time, which hid an address that waited for one.
let known = location.hash;
for (const name of ["pushState", "replaceState"] as const) {
  const real = history[name].bind(history);
  history[name] = (state, unused, url) => { const was = location.hash; quiet = true; try { real(state, unused, url); } finally { quiet = false; if (location.hash !== was) known = location.hash; } };
}
let quiet = false;
/** The app says a push itself when it opens a ticket (`hashMoved`): that one counts. */
class SaidByApp extends HashChangeEvent {}
Object.assign(globalThis, { HashChangeEvent: SaidByApp });
window.addEventListener("hashchange", (e) => { if (!(e instanceof SaidByApp) && (quiet || location.hash === known)) e.stopImmediatePropagation(); known = location.hash; });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetBackEntries } = await import("./backEntry");
const { App } = await import("./App");
/** An address typed or clicked, as browsers do it (happy-dom adds no entry and sends no popstate). */
const typed = (hash: string) => {
  const oldURL = location.href;
  history.pushState(null, "", hash);
  window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
};

const PIP = "a".repeat(32), MOSS = "b".repeat(32);
const at = new Date().toISOString();
const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: at, updatedAt: at, body: "" };
const named = { board: "west", boardName: "west", id: "t_two", title: "Garnet", state: "asks", status: "review", label: "Needs your answer", ask: "Red or blue?", who: PIP, at, by: PIP };
const garnet = { ...ticket, id: "t_two", title: "Garnet" };
const rowOf = (profile: string, t: typeof ticket) => ({ profile, profileName: profile, id: t.id, title: t.title, status: t.status, running: false, updatedAt: at, body: "", summary: "", prUrl: null });
const mate = (bot: string, label: string, main: boolean) => ({ bot, handle: label.toLowerCase(), label, does: "", main, running: false, last: { at, from: "teammate", text: "Hello" }, fresh: 0 });
let on = true;
/** How late the chats come (ms): the page has written its address by then, so the ticket's own entry gets the same one. */
let late = 0;

const get = (s: string) => document.querySelector<HTMLElement>(s);
const chatWith = () => get(".chatp-chat")?.getAttribute("aria-label") ?? null;
const beside = () => get(".tk.cur .tk-title")?.textContent ?? null;
const press = (key: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
const shows = (label: string | null) => wait(() => chatWith() === (label && `Chat with ${label}`), 3000, `the chat with ${label}, not ${chatWith()} at ${location.hash}`);
const address = (hash: string) => wait(() => location.hash === hash, 3000, `${hash}, not ${location.hash}`);

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  on = true;
  late = 0;
  resetBackEntries();
  localStorage.clear();
  window.happyDOM.setInnerWidth(1440);
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/floating-ais") return Response.json({ ais: [{ id: "teammate:sam", teammate: "sam", name: "Sam", kind: "claude", floating: true }] });
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [{ name: "sam", runsOn: { ai: "claude" } }] });
    if (url.searchParams.has("teamDefaults")) return Response.json({ shared: {}, board: { slug: "east", name: "east", path: "/east" }, small: null });
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}` })));
    if (url.pathname === "/api/chat-page" && late) await new Promise((done) => setTimeout(done, late));
    if (url.pathname === "/api/chat-page") return Response.json({ on, home: "east", homeName: "east", chats: on ? [mate(PIP, "Pip", true), mate(MOSS, "Moss", false)] : [], fresh: 0 });
    if (url.pathname.startsWith("/api/chat-page/chats/")) return Response.json({ bot: url.pathname.split("/")[4], home: "east", chat: null, older: null, tickets: { "west/t_two": named },
      entries: [{ uuid: "r1", at, kind: "reply", text: "On it.", tickets: [{ board: "west", ticketId: "t_two", title: "Garnet" }], saved: null }] });
    if (url.pathname === "/api/tickets") return Response.json(url.searchParams.get("scope") === "open" ? [rowOf("east", ticket), rowOf("west", garnet), { ...rowOf("west", garnet), id: "t_tool", title: "Citrine", mainTicket: { id: "t_two", title: "Garnet" } }] : []);
    if (url.pathname === "/api/chat-search") return Response.json({ hits: /velvet/.test(url.search) ? [{ board: "west", ticketId: "t_two", title: "Garnet", status: "review", uuid: "m1", at, who: "you", snippet: "the velvet ribbon" }] : [], total: 1, indexing: false });
    if (url.pathname === "/api/chat-page/tickets") return Response.json({ tickets: [named] });
    if (url.pathname.endsWith("/tickets")) return Response.json({ tickets: [url.pathname.includes("/west/") ? garnet : ticket], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
const start = async (hash: string) => {
  history.pushState(null, "", hash);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".sortable-card, .card, .chatp-chat"));
  await settled(30);
};
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

test("the ticket beside the chat asks for the search: it opens as with ⌘K, a second time closes it, and typed words and the ticket stay", async () => {
  await start(`#/~chat/${PIP}/west/t_two`);
  await wait(() => beside() === "Garnet");
  const box = get(".chatp-chat .composer textarea") as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "Half a thought");
  box.dispatchEvent(new Event("input", { bubbles: true }));
  const ask = async () => { window.dispatchEvent(new Event("ckanban:frame-search")); await settled(50); };
  await ask();
  expect(!!get(".cmdbar input")).toBe(true);
  await ask();
  expect([get(".cmdbar"), beside(), (get(".chatp-chat .composer textarea") as HTMLTextAreaElement).value]).toEqual([null, "Garnet", "Half a thought"]);
  // Over the whole window too, where no other key of the board works.
  get("[aria-label='Full screen']")!.click();
  await wait(() => get("[data-full]"));
  press("n");
  await settled(50);
  expect(get(".modal")).toBeNull();
  await ask();
  expect([!!get(".cmdbar input"), !!get("[data-full]")]).toEqual([true, true]);
});

test("opened on its address, the page shows that teammate and ticket; Back closes the ticket, then the page", async () => {
  await start(`#/~chat/${MOSS}/west/t_two`);
  await shows("Moss");
  await wait(() => beside() === "Garnet", 3000, "Garnet beside the chat");
  // It is about all boards: no bar with the name of one.
  expect(get(".topbar")).toBeNull();
  history.back();
  await wait(() => !beside());
  await address(`#/~chat/${MOSS}`);
  history.back();
  await shows(null);
  expect(location.hash).not.toContain("~chat");
  history.forward();
  await shows("Moss");
});

test("an address typed while a ticket stands beside the chat opens that chat", async () => {
  late = 80;
  await start(`#/~chat/${PIP}/west/t_two`);
  await wait(() => beside() === "Garnet", 3000, "Garnet beside the chat");
  typed(`#/~chat/${MOSS}`);
  await shows("Moss");
  await address(`#/~chat/${MOSS}`);
  expect(beside()).toBeNull();
  history.back();
  await shows(null);
  expect(location.hash).not.toContain("~chat");
});

test("G then H opens the page and Back returns to the board; while it is off the key and the address do nothing", async () => {
  await start("#/east");
  await wait(() => [...document.querySelectorAll(".rail button")].some((b) => b.textContent?.includes("Chat")));
  press("g"); press("h");
  await shows("Pip");
  await address("#/~chat");
  history.back();
  await shows(null);
  root.unmount();
  document.body.innerHTML = "";
  on = false;
  await start("#/east");
  press("g"); press("h");
  await settled(50);
  expect(chatWith()).toBeNull();
  typed("#/~chat");
  await settled(100);
  expect(chatWith()).toBeNull();
  await address("#/east");
});

const chatRouteNow = () => location.hash.includes("~chat");
for (const width of [1440, 390]) test(`${width}: a tapped reminder with the page off lands on the board, in an app that starts and in an open one`, async () => {
  window.happyDOM.setInnerWidth(width);
  on = false;
  late = 80;
  await start(`#/~chat/${PIP}`);
  await wait(() => !chatRouteNow() && get(".sortable-card, .card")?.textContent?.includes("Opal"));
  expect([chatWith(), !!get(".chatp, .chat-page")]).toEqual([null, false]);
  typed(`#/~chat/${PIP}`);
  await settled(100);
  await wait(() => !chatRouteNow());
  expect([!!get(".chatp, .chat-page"), !!get(".sortable-card, .card")]).toEqual([false, true]);
});

// ---- ⌘K on the page, and the phone's way back to the list ----

const frameSrc = () => get(".chatp-ticket:not([data-off]) iframe")?.getAttribute("src") ?? null;
const bar = () => get(".cmdbar");
/** ⌘K, the words, and the row that has them. */
const search = async (words: string, row: string) => {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
  const field = (await wait(() => get(".cmdbar input"))) as HTMLInputElement;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, words);
  field.dispatchEvent(new Event("input", { bubbles: true }));
  (await wait(() => [...document.querySelectorAll<HTMLElement>(".cmdbar-item")].find((r) => r.textContent!.includes(row)), 3000, `a row with ${row}`)).click();
  await wait(() => !bar());
  await settled(30);
};
const panel = () => get("aside.panel");
const sheet = () => get(".chatp-sheet");
/** The page as a reload starts it: the address and its entry stay, the app is new. */
const reload = async () => {
  root.unmount();
  document.body.innerHTML = "";
  resetBackEntries();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
};
const openChat = async () => {
  await start("#/east");
  await wait(() => [...document.querySelectorAll(".rail button, .phone-nav button")].some((b) => b.textContent?.includes("Chat")));
  if (window.innerWidth > 720) { press("g"); press("h"); }
  else {
    chatTab();
    (await wait(() => get(".chatp-lead"))).click();
  }
  await shows("Pip");
  await address(window.innerWidth > 720 ? "#/~chat" : `#/~chat/${PIP}`);
};

for (const [board, id, title] of [["west", "t_two", "Garnet"], ["east", "t_one", "Opal"]]) {
  test(`⌘K on the page: ${title} of ${board} opens beside the chat; closing it or a reload stays on the page`, async () => {
    await openChat();
    await search(title, title);
    await address(`#/~chat/${PIP}/${board}/${id}`);
    expect([frameSrc(), panel(), chatWith()]).toEqual([`/#/${board}/${id}`, null, "Chat with Pip"]);
    get(".chatp-ticket")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await address("#/~chat");
    expect(frameSrc()).toBeNull();
    await reload();
    await shows("Pip");
    await address("#/~chat");
    // The board under the page is still the one it was opened from.
    history.back();
    await shows(null);
    await address("#/east");
  });
}

test("⌘K on the page, then Back, Forward and a reload with the ticket open", async () => {
  await openChat();
  await search("Garnet", "Garnet");
  await address(`#/~chat/${PIP}/west/t_two`);
  history.back();
  await address("#/~chat");
  expect(frameSrc()).toBeNull();
  history.forward();
  await address(`#/~chat/${PIP}/west/t_two`);
  await wait(() => frameSrc() !== null);
  await reload();
  await shows("Pip");
  await address(`#/~chat/${PIP}/west/t_two`);
  await wait(() => frameSrc() === "/#/west/t_two");
});

test("⌘K: a message in a ticket's chat and a task open over the page, and Back returns to it", async () => {
  await openChat();
  for (const [words, row] of [["velvet", "ribbon"], ["Citrine", "Citrine"]]) {
    await search(words, row);
    await wait(() => location.hash.startsWith("#/west/t_two") && panel());
    // The task lies over its main ticket: a step of its own.
    if (location.hash.includes("sheet=")) {
      history.back();
      await address("#/west/t_two");
    }
    history.back();
    await address("#/~chat");
    await wait(() => !panel());
    expect(chatWith()).toBe("Chat with Pip");
  }
  history.back();
  await address("#/east");
});

test("⌘K away from the page still opens the ticket on its board", async () => {
  await start("#/east");
  await search("Garnet", "Garnet");
  await address("#/west/t_two");
  await wait(panel);
  expect(chatWith()).toBeNull();
});

test("phone: a ticket found from the page opens over it, and Back returns to the chat", async () => {
  window.happyDOM.setInnerWidth(390);
  await openChat();
  await search("Garnet", "Garnet");
  await address("#/west/t_two");
  await wait(panel);
  history.back();
  await address(`#/~chat/${PIP}`);
  await wait(() => !panel());
  expect([chatWith(), sheet()]).toEqual(["Chat with Pip", null]);
  history.back();
  await wait(list);
  history.back();
  await address("#/east");
});

test("phone: Back from a ticket of the sheet is the sheet at its place, then the chat, then the board", async () => {
  window.happyDOM.setInnerWidth(390);
  await openChat();
  (await wait(() => get(".chat-jump .waiting-btn"))).click();
  (await wait(sheet)).scrollTop = 120;
  get(".chatp-sheet .chatp-go")!.click();
  await address("#/west/t_two");
  await wait(panel);
  expect(sheet()).toBeNull();
  history.back();
  await wait(sheet, 3000, "the sheet again");
  expect([location.hash, panel(), sheet()!.scrollTop]).toEqual([`#/~chat/${PIP}`, null, 120]);
  history.back();
  await wait(() => !sheet());
  expect([location.hash, chatWith()]).toEqual([`#/~chat/${PIP}`, "Chat with Pip"]);
  history.back();
  await wait(list);
  history.back();
  await address("#/east");
  expect(chatWith()).toBeNull();
});

test("phone: a ticket opened from the chat returns to the chat, also after one from the sheet", async () => {
  window.happyDOM.setInnerWidth(390);
  await openChat();
  (await wait(() => get(".chat-jump .waiting-btn"))).click();
  (await wait(() => get(".chatp-sheet .chatp-go"))).click();
  await wait(panel);
  history.back();
  await wait(sheet, 3000, "the sheet again");
  history.back();
  await wait(() => !sheet());
  (await wait(() => get(".chat-log .tk-title"))).click();
  await wait(panel);
  history.back();
  await wait(() => !panel());
  await settled(50);
  expect([location.hash, sheet()]).toEqual([`#/~chat/${PIP}`, null]);
});

test("phone: Back from settings returns to the chat opened by a direct link over #/", async () => {
  window.happyDOM.setInnerWidth(390);
  const read = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    if (path.endsWith("/teammates")) return Response.json({ teammates: [
      { name: MOSS, handle: "moss", label: "Moss", does: "", canWork: true, runsOn: { ai: "claude", aiName: "Claude" } },
    ] });
    if (path.endsWith("/now")) return Response.json({ places: [{ kind: "desk", state: "working", ticketId: ticket.id, title: ticket.title }] });
    return read(path);
  }) as unknown as typeof fetch;
  await start(`#/~chat/${MOSS}`);
  await shows("Moss");
  get("[aria-label='Chat settings']")!.click();
  (await wait(() => phoneButton(".modal .tp-ln", "Moss's settings"))).click();
  await address("#/east");
  expect((await wait(() => get(".tp-switch .on"))).textContent).toBe("Settings");
  get(".tp-switch button")!.click();
  (await wait(() => get(".tp-columns button.tp-ln:has(.tp-dot)"))).click();
  await address("#/east/t_one");
  history.back();
  await address("#/east");
  expect(get(".tp-switch .on")?.textContent).toBe("Right now · 1");
  history.back();
  await address(`#/~chat/${MOSS}`);
  await shows("Moss");
});

test("phone: first visit to a teammate's own board keeps the ticket sheet's return place", async () => {
  window.happyDOM.setInnerWidth(390);
  const own = `teammate-${PIP}`;
  const read = globalThis.fetch;
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/chat-page/tickets") return Response.json({ tickets: [{ ...named, board: own }] });
    if (url.pathname === "/api/profiles" && url.searchParams.has("teammates")) {
      const boards = await (await read(path)).json();
      return Response.json([...boards, { slug: own, name: "Pip's board", path: "/own", ofTeammate: PIP }]);
    }
    if (url.pathname === `/api/profiles/${own}/tickets`) return Response.json({ tickets: [garnet], doneTotal: 0 });
    return read(path);
  }) as typeof fetch;
  await openChat();
  (await wait(() => get(".chat-jump .waiting-btn"))).click();
  (await wait(sheet)).scrollTop = 60;
  get(".chatp-sheet .chatp-go")!.click();
  await address(`#/${own}/t_two`);
  await wait(panel, 3000);
  history.back();
  await address(`#/~chat/${PIP}`);
  await wait(sheet, 2000, "the list after the first visit");
  expect(sheet()!.scrollTop).toBe(60);
});

// A worker message assigns location.hash. Give that assignment the same browser history as a clicked link.
const worker = Object.assign(new EventTarget(), { getRegistration: async () => undefined, ready: new Promise(() => {}) });
Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
Object.assign(window, { PushManager: class {}, Notification: Object.assign(class {}, { permission: "default" }), isSecureContext: true });
Object.defineProperty(location, "hash", { get: Object.getOwnPropertyDescriptor(Object.getPrototypeOf(location), "hash")!.get, set: typed });
const phoneButton = (selector: string, name: string) => [...document.querySelectorAll<HTMLElement>(selector)]
  .find(b => (b.getAttribute("aria-label") ?? b.textContent)?.trim().startsWith(name));
const menuPage = async (name: string) => {
  phoneButton(".phone-nav button", "Menu")!.click();
  (await wait(() => phoneButton(".phone-menu .sheet-item", name))).click();
};

for (const via of ["link", "alert"]) {
  const visit = () => {
    const hash = `#/~chat/${MOSS}`;
    if (via === "link") typed(hash);
    else worker.dispatchEvent(new MessageEvent("message", { data: { type: "open", hash } }));
  };
  for (const [name, selector] of [
    ["Inbox", ".phone-inbox"], ["Schedules", ".routine-page .segmented [aria-pressed=true]"],
    ["Automations", ".routine-page .segmented [aria-pressed=true]"], ["Team", ".team-page[aria-label=Team]"],
    ["Memory", ".team-page[aria-label=Memory]"], ["Dreaming", ".team-page[aria-label=Dreaming]"],
    ["Connections", ".connections-page"], ["Board settings", ".settings-page"],
    ["Quick chat", ".app.ask-route"], ["Board", ".board"], ["Chat", ".chatp-mates-list"],
  ]) test(`phone: chat ${via} from ${name} keeps the return page`, async () => {
    window.happyDOM.setInnerWidth(390);
    await start("#/east");
    if (name === "Inbox" || name === "Chat") phoneButton(".phone-nav button", name)!.click();
    else if (name === "Automations") window.dispatchEvent(new CustomEvent("ckanban:open-automations", { detail: {} }));
    else if (name === "Quick chat") {
      get(".board-search-btn")!.click();
      (await wait(() => phoneButton(".silver-header button", "All boards"))).click();
      // The command bar remembers the last ticket search across mounts.
      const input = await wait(() => get(".cmdbar input"));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Chat with Sam");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      (await wait(() => phoneButton(".cmdbar [role=option]", "Chat with Sam"))).click();
    }
    else if (name !== "Board") await menuPage(name);
    const here = () => selector.includes("segmented") ? get(selector)?.textContent === name : !!get(selector);
    await wait(here, 1000, name);
    await settled(30);
    // Even if Inbox wins the race to reopen before Chat, the page must retain its Back entry.
    const entry = history.state?.ckLayers?.[0];
    visit();
    await shows("Moss");
    await settled(30);
    if (entry) expect(history.state?.ckLayers?.[0]).toBe(entry);
    expect(chatWith()).toBe("Chat with Moss");
    await address(`#/~chat/${MOSS}`);
    history.back();
    await settled(60);
    expect([location.hash, !!list()]).toEqual(["#/~chat", true]);
    history.back();
    await settled(60);
    expect([location.hash, chatWith(), name === "Chat" ? !!get(".board") : here()]).toEqual(["#/east", null, true]);
  });

  test(`phone: cancel chat ${via} with unsaved settings`, async () => {
    window.happyDOM.setInnerWidth(390);
    await start("#/east");
    await menuPage("Board settings");
    const field = await wait(() => [...document.querySelectorAll<HTMLInputElement>(".bset-form input")].find(i => i.value === "east"));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "east 2");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await settled(30);
    visit();
    (await wait(() => phoneButton("[role=alertdialog] button", "Cancel"), 1000, "Cancel")).click();
    await settled(60);
    expect([field.isConnected, field.value, location.hash, chatWith(), !!get("[role=alertdialog]")]).toEqual([true, "east 2", "#/east", null, false]);
  });
}

const chatTab = () => phoneButton(".phone-nav button", "Chat")!.click();
const list = () => get(".chatp-mates-list");
for (const via of ["list", "alert", "search", "reload"]) test(`phone steps from ${via} through list to previous page`, async () => {
  window.happyDOM.setInnerWidth(390);
  await start("#/east");
  if (via === "alert") {
    phoneButton(".phone-nav button", "Inbox")!.click();
    await wait(() => get(".phone-inbox"));
    worker.dispatchEvent(new MessageEvent("message", { data: { type: "open", hash: `#/~chat/${MOSS}` } }));
  } else if (via === "reload") {
    typed(`#/~chat/${MOSS}`);
    await shows("Moss");
    await settled(40);
    await reload();
  } else {
    if (via === "search") await search("Open Chat", "Open Chat");
    else chatTab();
    await settled(80);
    expect(!!list()).toBe(true);
    get(".chatp-mate:not(.chatp-lead)")!.click();
  }
  await shows("Moss");
  await settled(40);
  history.back();
  await settled(80);
  expect([!!list(), location.hash, chatWith()]).toEqual([true, "#/~chat", null]);
  history.back();
  await wait(() => get(via === "alert" ? ".phone-inbox" : ".board"));
});

test("phone steps leave unread chats alone until opened", async () => {
  window.happyDOM.setInnerWidth(390);
  const read = globalThis.fetch, loads = new Set<string>(), seen = new Set<string>();
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/chat-page") return Response.json({ on, home: "east", chats:
      [mate(PIP, "Pip", true), mate(MOSS, "Moss", false)].map(c => ({ ...c, fresh: 2 })), fresh: 4 });
    const hit = url.pathname.match(/^\/api\/chat-page\/chats\/([^/]+)(\/seen)?$/);
    if (hit) (hit[2] ? seen : loads).add(hit[1]);
    return read(path);
  }) as unknown as typeof fetch;
  await start("#/east");
  press("Shift");
  chatTab();
  await settled(100);
  expect([[...loads], [...seen]]).toEqual([[], []]);
  expect(document.querySelectorAll(".chatp-mate .chatp-fresh")).toHaveLength(2);
  expect(get(".chatp-mate[aria-current]")).toBeNull();
  get(".chatp-mate:not(.chatp-lead)")!.click();
  await shows("Moss");
  press("Shift");
  await wait(() => seen.has(MOSS));
  chatTab();
  await wait(list);
  expect([[...loads], [...seen]]).toEqual([[MOSS], [MOSS]]);
});

test("phone: after a direct chat start, Chat from Inbox still returns to Inbox over #/", async () => {
  window.happyDOM.setInnerWidth(390);
  await start(`#/~chat/${PIP}`);
  await shows("Pip");
  phoneButton(".phone-nav button", "Inbox")!.click();
  await wait(() => get(".phone-inbox"));
  await settled(50);
  chatTab();
  await wait(list);
  get(".chatp-lead")!.click();
  await shows("Pip");
  get(".chatp-back")!.click();
  await wait(list);
  await settled(50);
  history.back();
  await settled(60);
  expect([!!get(".phone-inbox"), !!get(".board")]).toEqual([true, false]);
});

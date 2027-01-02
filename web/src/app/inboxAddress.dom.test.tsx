// The Inbox is the one list of what waits: the old Alerts address opens it, and Back from an alert lands on it or on the
// page the user was on, with no Back that does nothing.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
// As in a browser: a new hash is an entry without a state, and both events follow (happy-dom copies the state).
const { get: hashOf } = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(location), "hash")!;
Object.defineProperty(location, "hash", { configurable: true, get: () => hashOf!.call(location), set(hash: string) {
  const oldURL = location.href;
  if (hash === location.hash) return;
  history.pushState(null, "", hash);
  window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
} });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openAlert } = await import("../features/helper/push");
const { resetBackEntries } = await import("./backEntry");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (words: string, on = "button") => [...document.querySelectorAll<HTMLElement>(on)].find((b) => b.textContent!.trim().startsWith(words) || b.getAttribute("aria-label")?.startsWith(words));
const INBOX = "#/~messages", MESSAGE = "#/~messages/m1", TICKET = "#/east/t_onyx";
const page = () => get(".message-page, .messages-page") ? "Message" : get("aside.panel") ? "Ticket" : get(".phone-inbox") ? "Inbox" : get(".team-page") ? "Team" : get(".routine-page") ? "Schedules" : get(".board") ? "Board" : null;
const at = (name: string) => wait(() => page() === name, 5000, `the page ${name}, not ${page()} at ${location.hash}`);
const back = async () => { history.back(); await settled(60); };
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  resetBackEntries();
  const day = new Date().toISOString();
  const tickets = ["Opal", "Onyx"].map((title) => ({ id: `t_${title.toLowerCase()}`, title, status: "review", tags: [], createdAt: day, updatedAt: day, body: "" }));
  const waiting = [
    { id: "m1", key: "east/t_onyx", board: "east", boardName: "east", ticketId: "t_onyx", tickets: 1, oneLine: "Onyx waits", at: day, reminders: 0 },
    { id: "m2", key: null, board: null, boardName: null, ticketId: null, tickets: 0, practice: true, oneLine: "Practice alert", at: day, reminders: 0 },
  ];
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname === "/api/profiles") return Response.json(["east", "west"].map((slug) => ({ slug, name: slug, path: `/${slug}` })));
    if (/profiles\/\w+\/tickets$/.test(url.pathname)) return Response.json({ tickets: url.searchParams.get("scope") === "ids" ? [] : tickets, doneTotal: 0 });
    if (url.pathname === "/api/messages/alerts") return Response.json({ open: 2, waiting, handled: [] });
    if (url.pathname === "/api/inbox") return Response.json([]);
    if (url.pathname.startsWith("/api/messages/m")) return Response.json({ id: "m1", at: day, level: "urgent", oneLine: "Onyx waits", text: "Onyx waits", why: null, items: [], sends: [], readAt: day });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
});
afterEach(() => { root?.unmount(); root = null; document.body.innerHTML = ""; globalThis.fetch = original; });
const draw = async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => page());
};
/** The page loads on `hash`, in a tab that had nothing of the board's before. */
const start = async (hash: string, width: number) => {
  window.happyDOM.setInnerWidth(width);
  history.pushState({ start: true }, "", "#/before");
  history.pushState(null, "", hash);
  await draw();
  await settled(60);
};
/** Loads the page again: the history stays, everything in memory goes. */
const reload = async () => {
  root!.unmount();
  document.body.innerHTML = "";
  resetBackEntries();
  await draw();
  await settled(60);
};

for (const width of [390, 1280]) {
  test(`${width}: the old Alerts address opens the Inbox, also after a reload, and Back is the board`, async () => {
    await start(INBOX, width);
    await at("Inbox");
    expect(location.hash).toBe("#/east");
    expect(document.querySelectorAll(".alert-card").length).toBe(2);
    await reload();
    await at("Inbox");
    await back();
    expect(page()).toBe("Board");
    expect(history.state?.ckLayers ?? []).toEqual([]);
    // Off the Inbox, a reload stays on the board.
    await reload();
    expect(page()).toBe("Board");
  });

  test(`${width}: typed or tapped in an open board, the address opens the Inbox over the page the user was on`, async () => {
    await start("#/east", width);
    location.hash = INBOX;
    await at("Inbox");
    await back();
    expect([page(), location.hash]).toEqual(["Board", "#/east"]);
    location.hash = TICKET;
    await at("Ticket");
    location.hash = INBOX;
    await at("Inbox");
    await back();
    expect([page(), location.hash]).toEqual(["Ticket", TICKET]);
  });

  test(`${width}: on the Inbox already, the address leaves one Inbox and one Back`, async () => {
    await start("#/east", width);
    location.hash = INBOX;
    await at("Inbox");
    location.hash = INBOX;
    await settled(100);
    expect(page()).toBe("Inbox");
    await back();
    expect(page()).toBe("Board");
  });

  test(`${width}: a message that started the app: Back is the Inbox, then the board, with no dead step`, async () => {
    await start(MESSAGE, width);
    await at("Message");
    expect(get(".msg-back")!.textContent).toBe("‹ Inbox");
    get(".msg-back")!.click();
    await at("Inbox");
    await back();
    expect(page()).toBe("Board");
    await back();
    expect(history.state?.start).toBe(true);
  });

  test(`${width}: Details and Back return to the Inbox, also after a reload on the message`, async () => {
    await start(INBOX, width);
    await at("Inbox");
    const details = async () => {
      get(".alert-more-btn")!.click();
      (await wait(() => button("Details", ".menu-item, .sheet-item"))).click();
      await at("Message");
    };
    await details();
    expect(get(".msg-back")!.textContent).toBe("‹ Inbox");
    await back();
    expect(page()).toBe("Inbox");
    await details();
    await reload();
    expect(page()).toBe("Message");
    await back();
    await at("Inbox");
    await back();
    expect(page()).toBe("Board");
  });

  test(`${width}: a card's ticket opens over the Inbox: closing it or Back returns there`, async () => {
    await start(INBOX, width);
    for (const leave of [back, async () => get(width === 390 ? "aside.panel .phone-back" : 'aside.panel [aria-label="Close"]')!.click()]) {
      (await wait(() => button("Open ticket"))).click();
      await at("Ticket");
      expect(location.hash).toBe(TICKET);
      await leave();
      await at("Inbox");
    }
    await back();
    expect(page()).toBe("Board");
  });

  test(`${width}: a tapped notification over Team returns to Team`, async () => {
    await start("#/east", width);
    if (width === 390) {
      button("Menu", ".phone-nav button")!.click();
      (await wait(() => button("Team", ".menu-tiles button"))).click();
    } else button("Team", ".rail button")!.click();
    await at("Team");
    openAlert(MESSAGE);
    await at("Message");
    expect(get(".msg-back")!.textContent).toBe("‹ Back");
    get(".msg-back")!.click();
    await at("Team");
    await back();
    expect(page()).toBe("Board");
  });

  test(`${width}: a navigation button over a message leaves no step of the message behind`, async () => {
    await start("#/east", width);
    openAlert(MESSAGE);
    await at("Message");
    button("Board", width === 390 ? ".phone-nav button" : ".rail button")!.click();
    await at("Board");
    await settled(60);
    await back();
    expect(history.state?.start).toBe(true);
  });

  test(`${width}: there is no bell, no Alerts page and no handled list`, async () => {
    await start(INBOX, width);
    await at("Inbox");
    expect(button("Alerts", "header button, header a")).toBeUndefined();
    expect(document.querySelectorAll(".rail-inbox .rail-badge").length).toBe(width === 390 ? 0 : 1);
    expect(document.body.textContent).not.toMatch(/handled/i);
  });

  test(`${width}: an alert's ticket that is gone leads to the Inbox`, async () => {
    await start("#/east/t_gone?read=m1", width);
    (await wait(() => button("Open Inbox", ".banner button"))).click();
    await at("Inbox");
    await back();
    expect(page()).toBe("Board");
  });
}

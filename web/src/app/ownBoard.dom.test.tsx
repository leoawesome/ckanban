// A teammate's own board (lib/ownBoard.ts): its ticket opens with the board's name, no picker lists the board, and closing
// the ticket goes back to the board the user was on.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/west" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetBackEntries } = await import("./backEntry");
const { LAST_PROFILE } = await import("./appState");
const { App } = await import("./App");

const PIP = "a".repeat(32);
const OWN = `teammate-${PIP}`;
// Closing replaces the ticket address before returning to the last board. Only happy-dom
// sends hashchange for that replaceState, sometimes switching back after the redirect.
window.addEventListener("hashchange", (e) => {
  if (new URL(e.oldURL).hash === `#/${OWN}/t_kite` && new URL(e.newURL).hash === `#/${OWN}`) e.stopImmediatePropagation();
});
const escape = () => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
};
const at = new Date().toISOString();
const ticket = { id: "t_kite", title: "Find a kite shop", status: "review", tags: [], createdAt: at, updatedAt: at, body: "" };
const boards = [{ slug: "east", name: "East", path: "/east" }, { slug: "west", name: "West", path: "/west" }];
const own = { slug: OWN, name: "Pip's board", path: "/own", ofTeammate: PIP };
const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const never = () => new Promise<Response>(() => {});

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
let mine: object[];
beforeEach(() => {
  resetBackEntries();
  localStorage.clear();
  mine = boards;
  globalThis.fetch = (async (path: string) => {
    const u = new URL(path, location.href);
    switch (u.pathname) {
      case "/api/profiles": return Response.json(u.searchParams.has("teammates") ? [...mine, own] : mine);
      case "/api/chat-page": return Response.json({ on: true, home: OWN, homeName: own.name, chats: [], fresh: 0 });
      case `/api/profiles/${OWN}/tickets`: return Response.json({ tickets: [ticket], doneTotal: 0 });
      case `/api/profiles/${OWN}/tickets/t_kite`: return Response.json(ticket);
      case "/api/profiles/east/tickets": case "/api/profiles/west/tickets": return Response.json({ tickets: [], doneTotal: 0 });
    }
    return never();
  }) as unknown as typeof fetch;
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });
const start = async (hash: string, width: number) => {
  window.happyDOM.setInnerWidth(width);
  history.pushState(null, "", hash);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
};

for (const width of [1440, 390]) {
  test(`at ${width}px a link to its ticket shows the board's name, and closing it goes to the board used last`, async () => {
    localStorage.setItem(LAST_PROFILE, "west");
    await start(`#/${OWN}/t_kite`, width);
    await wait(() => get(".head-board"));
    expect(get(".head-board")!.textContent).toContain("Pip's board");
    expect(localStorage.getItem(LAST_PROFILE)).toBe("west");
    escape();
    await wait(() => !get(".head-board") && location.hash.startsWith("#/west"));
    await settled(30);
    expect(document.body.textContent).not.toContain("Pip's board");
  });
}

test("the board picker lists the user's boards only", async () => {
  localStorage.setItem(LAST_PROFILE, "west");
  await start(`#/${OWN}/t_kite`, 1440);
  await wait(() => get(".head-board"));
  escape();
  await wait(() => location.hash.startsWith("#/west"));
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "b", metaKey: true, bubbles: true, cancelable: true }));
  await wait(() => get(".board-switcher"));
  const text = get(".board-switcher")!.textContent!;
  expect([text.includes("East"), text.includes("West"), text.includes("Pip")]).toEqual([true, true, false]);
});

test("its ticket opens too when the user has no board at all", async () => {
  mine = [];
  await start(`#/${OWN}/t_kite`, 1440);
  await wait(() => get(".head-board"));
  expect(get(".modal")).toBeNull();
});

// Back over a changed description: it asks on a computer as on a phone, and no way of ending the edit leaves a Back step
// behind. The browser's history is a stand-in, since happy-dom's go() does nothing.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { close() {} addEventListener() {} } });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
mock.module("../chat/Chat", () => ({ Chat: () => null, AiNote: () => null }));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { resetBackEntries } = await import("../../app/backEntry");
const { closeSteps } = await import("../board/ticketHistory");
const { TicketDrawer } = await import("./TicketDrawer");

const ticket = { id: "sample", teammate: "claude", title: "A title", body: "Original", status: "planning", tags: [], createdAt: new Date().toISOString() } as unknown as Ticket;
let refuse = false;
globalThis.fetch = (async (url: string, init?: RequestInit) => {
  if (!url.endsWith("/tickets/sample")) return new Response("", { status: 404 });
  if (init?.method !== "PATCH") return Response.json(ticket);
  return refuse ? new Response("", { status: 500 }) : Response.json({ ...ticket, ...JSON.parse(String(init.body)) });
}) as unknown as typeof fetch;

const BOARD = "#/red";
const TICKET = "#/red/sample";
type Entry = { state: unknown; url: string };
let entries: Entry[] = [];
let at = 0;
const real = globalThis.history;
const fake = {
  get state() { return entries[at].state; },
  get length() { return entries.length; },
  pushState(state: unknown) { entries.splice(at + 1); entries.push({ state, url: entries[at].url }); at++; },
  replaceState(state: unknown, _: string, url?: string) { entries[at] = { state, url: url ?? entries[at].url }; real.replaceState(null, "", entries[at].url); },
  go(n: number) {
    setTimeout(() => {
      at = Math.max(0, at + n);
      real.replaceState(null, "", entries[at].url);
      window.dispatchEvent(new Event("popstate"));
    }, 0);
  },
  back() { fake.go(-1); },
};
Object.defineProperty(globalThis, "history", { configurable: true, value: fake });
let calm = true;
window.matchMedia = ((q: string) => ({ get matches() { return q.includes("reduced-motion") ? calm : q.includes("max-width") && innerWidth <= 720; }, addEventListener() {}, removeEventListener() {} })) as never;

let root: ReturnType<typeof createRoot>;
let closed = 0;
/** App.tsx closeTicket: back over the ticket's entries, or the board in its place when it was opened by its link. */
const closeTicket = () => {
  closed++;
  const steps = closeSteps(fake.state, "red");
  if (steps) fake.go(-steps);
  else fake.replaceState(null, "", BOARD);
  root.render(null);
};
const find = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s)!;
const wait = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const click = async (s: string) => { await act(async () => find(s).click()); await wait(); };
const back = async () => { await act(async () => fake.back()); await wait(); };
async function type(value: string) {
  await act(async () => {
    const box = find<HTMLTextAreaElement>(".desc-edit textarea");
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait();
}
async function edit(width = 1280, byLink = false) {
  (window as unknown as { happyDOM: { setViewport(v: object): void } }).happyDOM.setViewport({ width, height: 844 });
  entries = byLink ? [{ state: null, url: "about" }, { state: null, url: TICKET }] : [{ state: null, url: BOARD }, { state: { ckDepth: 1, ckBoard: "red" }, url: TICKET }];
  at = 1;
  real.replaceState(null, "", TICKET);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(TicketDrawer, { profile: { slug: "red", provider: "claude" } as Profile, ticket, tickets: [ticket], onOpenTicket() {}, onClose: closeTicket })));
  if (width < 720) await click(".phone-who .ticket-title");
  await click(".details-desc .section-head .btn");
}
const asks = () => !!document.querySelector(".confirm")?.textContent?.includes("Discard draft?");
const text = () => find<HTMLTextAreaElement>(".desc-edit textarea").value;

beforeEach(() => { closed = 0; calm = true; refuse = false; });
afterEach(async () => {
  await act(async () => root.unmount());
  await wait();
  resetBackEntries();
  document.body.replaceChildren();
  localStorage.clear();
});

test("computer: Back over a changed description asks, each time, and Cancel keeps the words", async () => {
  await edit();
  await type("Changed");
  for (let i = 0; i < 2; i++) {
    await back();
    expect(asks()).toBe(true);
    expect(closed).toBe(0);
    expect(location.hash).toBe(TICKET);
    await click(".confirm .btn");
    expect(asks()).toBe(false);
    expect(text()).toBe("Changed");
  }
});

for (const [name, motion] of [["", false], [" with reduced motion", true]] as const) {
  for (const byLink of [false, true]) {
    test(`computer: Discard closes the ticket to the board${byLink ? ", opened by its link" : ""}${name}`, async () => {
      calm = motion;
      await edit(1280, byLink);
      await type("Changed");
      await back();
      await click(".confirm .danger");
      await wait(400);
      expect(closed).toBe(1);
      expect(location.hash).toBe(BOARD);
      expect(asks()).toBe(false);
      // The board itself, with no dead step in front of what was before it.
      expect(at).toBe(byLink ? 1 : 0);
      expect(fake.state).toBeNull();
    });
  }
}

test("computer: an unchanged, saved, cancelled or typed-back description leaves in one Back", async () => {
  for (const how of ["unchanged", "saved", "cancelled", "typed back"]) {
    await edit();
    expect(at).toBe(1);
    if (how !== "unchanged") {
      await type("Changed");
      expect(at).toBe(2);
    }
    if (how === "saved") await click(".desc-edit .primary");
    if (how === "cancelled") {
      await click(".desc-edit .form-actions .ghost");
      await click(".confirm .danger");
    }
    if (how === "typed back") await type("Original");
    expect([how, at, fake.state]).toEqual([how, 1, { ckDepth: 1, ckBoard: "red" }]);
    await back();
    expect([how, asks(), location.hash]).toEqual([how, false, BOARD]);
    await act(async () => root.unmount());
    document.body.replaceChildren();
  }
});

test("computer: a save that fails still asks on Back", async () => {
  refuse = true;
  await edit();
  await type("Changed");
  await click(".desc-edit .primary");
  await back();
  expect(asks()).toBe(true);
  expect(location.hash).toBe(TICKET);
});

test("phone: Back asks over a changed description as before; Discard closes the sheet, not the ticket", async () => {
  await edit(390);
  await type("Changed");
  await back();
  expect(asks()).toBe(true);
  await click(".confirm .btn");
  expect(text()).toBe("Changed");
  await back();
  await click(".confirm .danger");
  expect(document.querySelector(".ticket-sheet")).toBeNull();
  expect(closed).toBe(0);
  expect(at).toBe(1);
  await back();
  expect(location.hash).toBe(BOARD);
});

test("phone: Cancel asks over a changed description; Discard ends the edit and the sheet stays", async () => {
  await edit(390);
  await type("Changed");
  await click(".desc-edit .form-actions .ghost");
  expect(asks()).toBe(true);
  await click(".confirm .btn");
  expect(text()).toBe("Changed");
  await click(".desc-edit .form-actions .ghost");
  await click(".confirm .danger");
  expect(find(".desc-edit")).toBeNull();
  expect(find(".ticket-sheet")).toBeTruthy();
  expect(closed).toBe(0);
});

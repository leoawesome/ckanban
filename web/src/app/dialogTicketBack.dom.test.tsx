// A ticket opened from Browsers, Devices, Phone access or a card's ideas on a phone: one Back returns to the
// board, and no empty step is left behind, also when the ticket is another board's.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
const button = (text: string, inside = "body") => [...document.querySelectorAll<HTMLElement>(`${inside} button`)].find((b) => b.textContent!.trim().startsWith(text));
const tap = async (find: () => HTMLElement | null | undefined) => { (await wait(find))!.click(); await settled(60); };
const back = async () => { history.back(); await settled(60); };
const layers = () => (history.state as { ckLayers?: string[] } | null)?.ckLayers ?? [];

/** The ticket every list below names: on this board or another. */
let there = { board: "east", id: "t_onyx" };
const day = new Date().toISOString();
const ticket = (id: string, more = {}) => ({ id, title: id, status: "review", tags: [], createdAt: day, updatedAt: day, body: "", ...more });
const boards: Record<string, object[]> = {
  east: [ticket("t_opal", { ideas: [{ id: "i1", title: "Amber", why: "", at: day }], ideaCards: { i1: { state: "doing", at: day } } }), ticket("t_onyx")],
  west: [ticket("t_pearl")],
};
const user = () => ({ slug: there.board, board: there.board, id: there.id, kind: "ticket", title: "The holder", since: day });
const answers: Record<string, () => unknown> = {
  "/api/profiles": () => ["east", "west"].map((s) => ({ slug: s, name: s, path: "/" + s })),
  "/api/always-ok": () => [],
  "/api/activity": () => ({ items: [] }),
  "/api/activity/history": () => ({ missing: [], rows: [{ key: "sent:1", at: day, kinds: ["sent"], outcome: "sent", title: "To Ann", text: "Hi", open: { to: "here" }, message: { id: "m", at: day, board: there.board, ticketId: there.id, title: "x", to: "Ann", where: "Slack", text: "Hi" } }], before: null }),
  "/api/devices": () => [{ name: "solo", capacity: 1, description: "", using: [user()], waiting: [] }],
  "/api/browsers": () => ({ chrome: { installed: true }, browsers: [], boards: [], connected: [], boardBrowsers: [{ name: "Solo", id: "solo", sharing: "single", default: true,
    state: "hidden", note: "", signIn: "Not checked", signedInByHand: [], holders: [user()], inUse: 1, turn: { usedBy: user(), waiting: 0 } }] }),
};
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  window.happyDOM.setInnerWidth(390);
  history.pushState(null, "", "#/east");
  globalThis.fetch = (async (path: string) => {
    const { pathname } = new URL(path, location.href);
    if (answers[pathname]) return Response.json(answers[pathname]());
    const list = pathname.match(/profiles\/(\w+)\/tickets$/);
    if (list) return Response.json({ tickets: boards[list[1]], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".card"));
});
afterEach(() => { root.unmount(); document.body.innerHTML = ""; globalThis.fetch = original; });

/** Browsers and Devices have no row in the phone's menu: they open from the command bar. */
const command = async (item: string) => {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, metaKey: true, bubbles: true }));
  const input = await wait(() => get<HTMLInputElement>(".cmdbar input"));
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, item);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await tap(() => [...document.querySelectorAll<HTMLElement>('.cmdbar [role="option"]')].find((o) => o.textContent!.startsWith(item)));
};
const places: [string, () => Promise<void>][] = [
  ["Browsers", async () => { await command("Browsers"); await tap(() => button("Solo", ".auto-list")); await tap(() => get(".browser-use-task")); }],
  ["Shared devices", async () => { await command("Devices"); await tap(() => get("button.device-ticket")); }],
];
for (const [name, open] of places) for (const at of [{ board: "east", id: "t_onyx" }, { board: "west", id: "t_pearl" }]) {
  test(`${name}, a ticket on ${at.board}: one Back is the board, with no empty step`, async () => {
    there = at;
    const steps = history.length;
    await open();
    await wait(() => location.hash === `#/${at.board}/${at.id}`);
    await settled(60);
    expect(layers()).toEqual([]);
    expect(history.length).toBe(steps + 1);
    await back();
    expect(location.hash).toBe("#/east");
    expect(layers()).toEqual([]);
    expect(get(".modal")).toBeNull();
  });
}

test("a card's ideas, Open ticket chat: one Back is the board, with no empty step", async () => {
  const steps = history.length;
  await tap(() => get(".badge.ideas"));
  await tap(() => get(".idea-verify"));
  await wait(() => location.hash === "#/east/t_opal");
  await settled(60);
  expect(layers()).toEqual([]);
  expect(history.length).toBe(steps + 1);
  await back();
  expect(location.hash).toBe("#/east");
  expect(layers()).toEqual([]);
});

test("Activity search opens All and Sent messages search opens Sent. Back restores the open message and scroll", async () => {
  there = { board: "west", id: "t_pearl" };
  await command("Activity");
  await wait(() => get(".activity-line"));
  expect(location.hash).toBe("#/~activity");
  expect(get(".topbar")).toBeNull();
  expect(get(".activity-filters [aria-pressed=true]")?.textContent).toBe("All");
  await back();
  await wait(() => get(".card"));
  await command("Sent messages");
  await tap(() => get(".activity-line"));
  expect(location.hash).toBe("#/~activity/sent");
  get(".activity-scroll")!.scrollTop = 230;
  await tap(() => button("Open the ticket"));
  await wait(() => location.hash === "#/west/t_pearl");
  await back();
  expect(location.hash).toBe("#/~activity/sent");
  expect(get(".activity-filters [aria-pressed=true]")?.textContent).toBe("Sent");
  expect(get(".activity-scroll")?.scrollTop).toBe(230);
  expect(button("Open the ticket")).toBeTruthy();
  await back();
  expect(location.hash).toBe("#/east");
});

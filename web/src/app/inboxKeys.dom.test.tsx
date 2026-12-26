// The Inbox by keyboard on a computer: I puts the keyboard on the first row, the arrows go through urgent cards and rows
// alike, D and S act on the row with the keyboard, Esc shows the board. A finger or a mouse moves no keyboard.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { settled, until } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
window.happyDOM.setInnerWidth(1280);
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
let touch = false;
window.matchMedia = ((q: string) => ({ get matches() { return (/^\(max-width: 720px\)$/.test(q) && innerWidth <= 720) || (touch && q.includes("coarse")); }, addEventListener() {}, removeEventListener() {} })) as never;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const wait = <T,>(read: () => T | null | undefined | false) => until(read, 5000);
const at = new Date().toISOString();
const row = (n: number) => ({ profile: "west", profileName: "West", id: `t_${n}`, title: `Cake ${n}`, status: "review", attention: { kind: "review", label: "Ready for review", since: new Date(Date.now() - n * 60_000).toISOString() } });
const original = globalThis.fetch;
let root: ReturnType<typeof createRoot> | null = null;
let sent: string[] = [];
afterEach(() => { root?.unmount(); root = null; document.body.innerHTML = ""; localStorage.clear(); history.replaceState(null, "", "#/east"); globalThis.fetch = original; touch = false; });

async function board({ rows = [1, 2, 3], urgent = [] as number[] } = {}) {
  sent = [];
  let list = rows.map(row);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { pathname: path, search } = new URL(url, location.href);
    const id = /\/tickets\/([^/]+)/.exec(path)?.[1];
    if (id && init?.method && init.method !== "GET") {
      const done = path.endsWith("/snooze") ? "snooze" : JSON.parse(String(init.body)).status;
      sent.push(`${done} ${id}`);
      list = list.filter((r) => r.id !== id);
      return Response.json({ id, status: "done" });
    }
    if (id && path.endsWith(`/tickets/${id}`)) return Response.json({ id, status: "review", order: 1, outcome: "done" });
    if (path === "/api/inbox") return Response.json(list);
    if (path === "/api/tickets" || path.includes("open-tickets")) return Response.json([]);
    if (path === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (path.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (path.endsWith("/alerts")) return Response.json(search ? { open: urgent.length } : { open: urgent.length, handled: [], waiting: urgent.map((n) => ({ id: `a${n}`, board: "west", boardName: "West", ticketId: `t_${n}`, tickets: 1, oneLine: `Urgent ${n}`, at, reminders: 0 })) });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => document.querySelector(".dock button, .phone-nav button"));
  await settled(60);
}
const key = (k: string, repeat = false) => {
  const e = new KeyboardEvent("keydown", { key: k, repeat, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(e);
  return e;
};
/** The row or card with the keyboard. */
const on = () => document.activeElement?.closest(".urgent-row, .inbox-entry")?.querySelector(".alert-text, .inbox-title")?.textContent ?? null;
const inbox = () => document.querySelector(".phone-inbox");
/** Long enough for a cleared row to go and the pause after it to end. */
const cleared = () => settled(600);

test("I, Down, S snoozes the second row, and the one that moved up has the keyboard", async () => {
  await board();
  key("i");
  await wait(() => on() === "Cake 1");
  key("ArrowDown");
  expect(on()).toBe("Cake 2");
  key("s");
  await cleared();
  expect(sent).toEqual(["snooze t_2"]);
  await wait(() => on() === "Cake 3");
});

test("the arrows go through urgent cards too, and D held on one clears only that", async () => {
  await board({ rows: [1, 2, 3], urgent: [1, 2] });
  key("i");
  await wait(() => on() === "Urgent 1");
  key("ArrowDown");
  expect(on()).toBe("Urgent 2");
  key("ArrowDown");
  expect(on()).toBe("Cake 3");
  key("ArrowUp");
  key("ArrowUp");
  expect(on()).toBe("Urgent 1");
  key("d");
  for (let i = 0; i < 8; i++) { await settled(100); key("d", true); }
  expect(sent).toEqual(["done t_1"]);
  expect(on()).toBe("Urgent 2");
  key("End");
  expect(on()).toBe("Cake 3");
  key("Home");
  expect(on()).toBe("Urgent 2");
});

test("opened with the mouse nothing is selected until Down; after a click on Snooze the row that moved up is", async () => {
  await board();
  document.querySelector<HTMLButtonElement>('button[title="Inbox (I)"]')!.click();
  await wait(() => document.querySelectorAll(".inbox-title").length === 3);
  await settled(60);
  expect(on()).toBeNull();
  key("d");
  key("ArrowDown");
  expect(on()).toBe("Cake 1");
  (document.activeElement as HTMLElement).blur();
  [...document.querySelectorAll<HTMLButtonElement>(".inbox-entry")[1].querySelectorAll("button")].find((b) => b.textContent === "Snooze")!.click();
  await cleared();
  expect(sent).toEqual(["snooze t_2"]);
  expect(on()).toBe("Cake 3");
});

test("Esc shows the board; an open menu takes it first", async () => {
  await board();
  key("i");
  await wait(() => on() === "Cake 1");
  document.querySelector<HTMLButtonElement>(".row-more-btn")!.click();
  await wait(() => document.querySelector(".row-more-menu"));
  key("Escape");
  await wait(() => !document.querySelector(".row-more-menu"));
  expect(inbox()).not.toBeNull();
  key("Escape");
  await wait(() => !inbox());
});

test("no key acts while typing", async () => {
  await board();
  key("i");
  await wait(() => on() === "Cake 1");
  const field = document.body.appendChild(document.createElement("input"));
  field.focus();
  for (const k of ["ArrowDown", "s", "d", "Escape"]) expect(key(k).defaultPrevented).toBe(false);
  await cleared();
  expect(sent).toEqual([]);
  expect(document.activeElement).toBe(field);
  expect(inbox()).not.toBeNull();
});

test("an empty Inbox takes the keys quietly, and what comes later doesn't grab the keyboard", async () => {
  await board({ rows: [] });
  key("i");
  await wait(() => inbox()?.textContent!.includes("Nothing needs you"));
  for (const k of ["ArrowDown", "ArrowUp", "End", "d", "s"]) key(k);
  expect(sent).toEqual([]);
  expect(document.activeElement).toBe(document.body);
  key("Escape");
  await wait(() => !inbox());
});

test("⌘K's Open Inbox puts the keyboard on the first row; tapped on a touch screen it doesn't", async () => {
  const viaBar = async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
    const open = await wait(() => [...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent!.includes("Open Inbox")));
    open.click();
    await wait(() => document.querySelectorAll(".inbox-title").length === 3);
    await settled(80);
  };
  await board();
  await viaBar();
  expect(on()).toBe("Cake 1");
  root!.unmount();
  document.body.innerHTML = "";
  history.replaceState(null, "", "#/east");
  touch = true;
  await board();
  await viaBar();
  expect(on()).toBeNull();
});

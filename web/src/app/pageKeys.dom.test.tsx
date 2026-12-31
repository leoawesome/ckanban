import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, afterEach, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { openAlert } = await import("../features/helper/push");
const { App } = await import("./App");

const get = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector<T>(s);
/** A key press where the keyboard is (or in `on`), as the browser sends it. */
const press = (key: string, init: KeyboardEventInit = {}, on: Element = document.activeElement ?? document.body) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  on.dispatchEvent(e);
  return e;
};
/** Esc until it is gone: the first can come before a dialog just drawn listens for it. */
const shut = (s: string) => wait(() => { if (get(s)) press("Escape", {}, document.body); return !get(s); });
/** Opens an action from the command bar by its words. */
async function command(words: string) {
  press("k", { metaKey: true });
  await wait(() => get(".cmdbar input"));
  const row = [...document.querySelectorAll<HTMLElement>(".cmdbar-item")].find((r) => r.textContent?.startsWith(words))!;
  row.click();
  await wait(() => !get(".cmdbar"));
}

const original = globalThis.fetch;
let root: ReturnType<typeof createRoot>;
beforeEach(async () => {
  history.replaceState(null, "", "#/east");
  const ticket = { id: "t_one", title: "Opal", status: "review", tags: [], createdAt: new Date().toISOString(), body: "" };
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href).pathname;
    if (url === "/api/profiles") return Response.json([{ slug: "east", name: "east", path: "/east" }]);
    if (/^\/api\/profiles\/east\/tickets$/.test(url)) return Response.json({ tickets: [ticket], doneTotal: 0 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  root.render(createElement(App));
  await wait(() => get(".rail-board")?.getAttribute("aria-label")?.includes("needs you"));
});
afterEach(() => {
  root.unmount();
  document.body.innerHTML = "";
  globalThis.fetch = original;
});

const PAGES = { Schedules: ".routine-page", Automations: ".routine-page", Connections: ".connections-page" };
for (const [name, page] of Object.entries(PAGES)) {
  test(`the board's single keys work on ${name}`, async () => {
    const open = async () => { await command(name); await wait(() => get(page)); };
    await open();
    press("?");
    await wait(() => get(".shortcuts"));
    await shut(".shortcuts");
    press("b");
    await wait(() => get(".board-switcher"));
    await shut(".board-switcher");
    press("n");
    await wait(() => get(".overlay")?.textContent?.startsWith("New ticket"));
    await shut(".overlay");
    press("t");
    await wait(() => get(".team-page"));
    await open();
    press("i");
    await wait(() => get(".phone-inbox"));
    await open();
    press("/");
    await wait(() => get(".board.bento") && document.activeElement?.getAttribute("aria-keyshortcuts") === "/");
  });
}

const current = () => get(".rail [aria-current]")?.getAttribute("aria-label")?.split(",")[0];
const list = () => get(".goto");

test("G then a letter opens each page, typed fast or from the list", async () => {
  // Without a pause: the second key comes before the list is drawn.
  press("g"); press("s");
  await wait(() => current() === "Schedules");
  expect(list()).toBeNull();
  press("g");
  await wait(list);
  expect([...document.querySelectorAll(".goto kbd")].map((k) => k.textContent)).toEqual(["B", "S", "A", "M", "D", ",", "C", "U"]);
  press("m");
  await wait(() => current() === "Memory");
  press("g"); press("d");
  await wait(() => current() === "Dreaming");
  press("g"); press(",");
  await wait(() => current() === "Board settings");
  press("g"); press("c");
  await wait(() => get("header strong")?.textContent === "Connections");
  press("g");
  await wait(list);
  [...document.querySelectorAll<HTMLElement>(".goto button")].find((b) => b.textContent?.startsWith("Automations"))!.click();
  await wait(() => get(".segmented [aria-pressed=true]")?.textContent === "Automations" && !list());
  press("g"); press("b");
  await wait(() => get(".board.bento"));
});

test("another key, G again, Esc or a click outside only closes the Go to list", async () => {
  for (const key of ["n", "g", "Escape", "t"]) {
    press("g");
    await wait(list);
    press(key);
    await wait(() => !list());
    await settled(20);
    expect(get(".overlay")).toBeNull();
    expect(current()).toBe("Board");
  }
  press("g");
  await wait(list);
  document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  await wait(() => !list());
});

test("V filters the board to what needs you and says so, V again shows everything", async () => {
  press("v");
  await wait(() => get(".silver-results"));
  expect(get(".silver-results span")!.textContent).toBe("Needs you");
  press("v");
  await wait(() => !get(".silver-results"));
});

test("the new keys stay quiet while typing, composing or with a modifier held", async () => {
  const box = get("[aria-keyshortcuts='/']")!;
  for (const key of ["g", "v", "a", ".", "/", "N"]) expect(press(key, { shiftKey: key === "N" }, box).defaultPrevented).toBe(false);
  for (const held of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { isComposing: true }]) for (const key of ["g", "v"]) press(key, held, document.body);
  await settled(20);
  expect(list()).toBeNull();
  expect(get(".silver-results")).toBeNull();
  expect(get(".overlay")).toBeNull();
});

test("typing alerts in the command bar finds Inbox first", async () => {
  for (const words of ["alerts", "Alert"]) {
    press("k", { metaKey: true });
    const box = await wait(() => get<HTMLInputElement>(".cmdbar input"));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, words);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(() => get(".cmdbar-item")?.textContent?.startsWith("Open Inbox"));
    expect([...document.querySelectorAll(".cmdbar-item")].filter((r) => /^Alerts/.test(r.textContent!))).toEqual([]);
    press("Enter", {}, box);
    await wait(() => get(".phone-inbox") && !get(".cmdbar"));
    press("g"); press("b");
    await wait(() => get(".board.bento"));
  }
});

test("a page opened from a message over it can be left for another page", async () => {
  const go = async (key: string, ready: () => unknown) => { press("g"); press(key); await wait(ready); await settled(30); };
  await go("m", () => current() === "Memory");
  openAlert("#/~messages/m_1");
  await wait(() => get(".messages-page"));
  await go("m", () => current() === "Memory");
  await go(",", () => current() === "Board settings");
  expect(get(".messages-page")).toBeNull();
  expect(current()).toBe("Board settings");
});

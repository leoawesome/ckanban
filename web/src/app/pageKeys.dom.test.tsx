import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

const get = (s: string) => document.querySelector<HTMLElement>(s);
async function wait(ready: () => unknown) {
  for (let i = 0; i < 200 && !ready(); i++) await Bun.sleep(10);
  expect(!!ready()).toBe(true);
}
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
  await wait(() => get(".dock-board .dock-badge"));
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

const current = () => get(".dock [aria-current]")?.getAttribute("aria-label")?.split(",")[0];
const list = () => get(".goto");

test("G then a letter opens each page, typed fast or from the list", async () => {
  // Without a pause: the second key comes before the list is drawn.
  press("g"); press("s");
  await wait(() => current() === "Schedules");
  expect(list()).toBeNull();
  press("g");
  await wait(list);
  expect([...document.querySelectorAll(".goto kbd")].map((k) => k.textContent)).toEqual(["B", "S", "A", "M", ",", "L", "C", "U"]);
  press("m");
  await wait(() => current() === "Memory");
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
    await Bun.sleep(20);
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
  expect(get(".silver-results span")!.textContent).toBe("Needs you: 0 of 1 ticket");
  press("v");
  await wait(() => !get(".silver-results"));
});

test("the new keys stay quiet while typing, composing or with a modifier held", async () => {
  const box = get("[aria-keyshortcuts='/']")!;
  for (const key of ["g", "v", "a", ".", "/", "N"]) expect(press(key, { shiftKey: key === "N" }, box).defaultPrevented).toBe(false);
  for (const held of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }, { isComposing: true }]) for (const key of ["g", "v"]) press(key, held, document.body);
  await Bun.sleep(20);
  expect(list()).toBeNull();
  expect(get(".silver-results")).toBeNull();
  expect(get(".overlay")).toBeNull();
});

test("a page opened again from Alerts over it can be left for another page", async () => {
  const go = async (key: string, ready: () => unknown) => { press("g"); press(key); await wait(ready); await Bun.sleep(30); };
  const alerts = () => get("header strong")?.textContent === "Alerts";
  await go("m", () => current() === "Memory");
  await go("l", alerts);
  await go("m", () => current() === "Memory");
  await go(",", () => current() === "Board settings");
  expect(alerts()).toBe(false);
  expect(current()).toBe("Board settings");
});

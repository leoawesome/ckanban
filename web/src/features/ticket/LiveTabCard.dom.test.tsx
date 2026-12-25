// The live picture of a task's browser tab and its enlarged view, in a browser-like page (happy-dom, which has no layout:
// sizes are given by hand). The board's answers are stand-ins, let out one by one.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { LiveTabCard } = await import("./LiveTabCard");

type Answer = { status?: number; page?: string; error?: string };
let asked: { big: boolean; answer: (a?: Answer) => Promise<void> }[] = [];
let open = 0, most = 0, pictures = 0;
let show: (running?: boolean) => void;
let end: () => void;

beforeEach(async () => {
  jest.useFakeTimers();
  asked = []; open = most = pictures = 0;
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  URL.createObjectURL = () => `blob:picture-${++pictures}`;
  URL.revokeObjectURL = () => {};
  globalThis.fetch = ((url: string) => {
    most = Math.max(most, ++open);
    return new Promise((done) => {
      asked.push({ big: url.endsWith("?size=big"), answer: (a = {}) => act(async () => {
        open--;
        const status = a.status ?? 200;
        done({ ok: status < 300, status, statusText: "", headers: new Headers({ "x-browser-name": "Kanban", "x-page-url": encodeURIComponent(a.page ?? "https://en.wikipedia.org/wiki/Kanban") }),
          blob: async () => new Blob(["x"]), json: async () => ({ error: a.error }) });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }) });
    });
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  show = (running = true) => act(() => root.render(createElement(LiveTabCard, { slug: "b", ticketId: "t1", running })));
  end = () => act(() => root.unmount());
  show();
  await last().answer();
});
afterEach(() => { end(); document.body.innerHTML = ""; jest.useRealTimers(); });

const last = () => asked[asked.length - 1];
const pass = (ms: number) => act(() => { jest.advanceTimersByTime(ms); });
const view = () => document.querySelector<HTMLElement>("[role=dialog]");
const stage = () => view()!.querySelector<HTMLElement>(".live-view-stage")!;
const img = () => stage().querySelector("img")!;
const zoom = () => view()!.querySelector(".zoom-bar strong")!.textContent;
const button = (name: string) => [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.startsWith(name))!;
const click = (el: HTMLElement) => act(() => { el.click(); });
const note = () => view()!.querySelector(".live-view-note")!.textContent;

/** Opens the view with its first sharp picture, in a stage of 1000 x 500 where the whole picture fits. */
async function enlarge() {
  click(button("Enlarge"));
  await last().answer();
  const s = stage();
  Object.defineProperty(s, "clientWidth", { value: 1000 });
  Object.defineProperty(s, "clientHeight", { value: 500 });
  s.getBoundingClientRect = () => new DOMRect(0, 60, 1000, 500);
  img().getBoundingClientRect = () => {
    const z = parseInt(zoom()!) / 100; // happy-dom drops the style's container units
    return new DOMRect(-s.scrollLeft, 60 - s.scrollTop, 1000 * z, 500 * z);
  };
  loaded();
}
function loaded() {
  Object.defineProperty(img(), "naturalWidth", { value: 2000, configurable: true });
  Object.defineProperty(img(), "naturalHeight", { value: 1000, configurable: true });
  act(() => { img().dispatchEvent(new Event("load")); });
}
/** Sends an event with the given fields; false when the page's own answer to it was stopped. */
function send(el: HTMLElement, type: string, fields: object): boolean {
  const e = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {});
  for (const [k, value] of Object.entries(fields)) Object.defineProperty(e, k, { value });
  let went = true;
  act(() => { went = el.dispatchEvent(e); });
  return went;
}
const partUnder = (x: number, y: number) => {
  const p = img().getBoundingClientRect();
  return [(x - p.left) / p.width, (y - p.top) / p.height].map((n) => Math.round(n * 1000) / 1000);
};
function press(from: number, to = from) {
  const at = (type: string, x: number) => act(() => { img().dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: 200, button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse" })); });
  at("pointerdown", from);
  if (to !== from) at("pointermove", to);
  at("pointerup", to);
  act(() => { img().dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: to, clientY: 200 })); });
}

test("the card asks for the light picture every 3 s; enlarged, the sharp one at once and every 1 s", async () => {
  expect(asked.map((a) => a.big)).toEqual([false]);
  pass(2900);
  expect(asked.length).toBe(1);
  pass(100);
  expect(asked.length).toBe(2);
  await last().answer();
  click(button("Enlarge"));
  expect(asked.map((a) => a.big)).toEqual([false, false, true]);
  await last().answer();
  pass(900);
  expect(asked.length).toBe(3);
  pass(100);
  expect(asked.length).toBe(4);
  await last().answer();
  click(button("Close"));
  expect(view()).toBeNull();
  expect(last().big).toBe(false);
  await last().answer();
  const n = asked.length;
  pass(2900);
  expect(asked.length).toBe(n);
});

test("never two requests at once: enlarging waits for the open one, then asks for the sharp one", async () => {
  pass(3000);
  click(button("Enlarge"));
  pass(10_000);
  expect(asked.length).toBe(2);
  await last().answer();
  pass(0);
  expect(last().big).toBe(true);
  pass(10_000);
  expect(asked.length).toBe(3);
  expect(most).toBe(1);
});

test("nothing is asked while the page is hidden, and at once when it is back", async () => {
  await enlarge();
  const n = asked.length;
  const see = (v: string) => { Object.defineProperty(document, "visibilityState", { value: v, configurable: true }); act(() => { document.dispatchEvent(new Event("visibilitychange")); }); };
  see("hidden");
  pass(20_000);
  expect(asked.length).toBe(n);
  see("visible");
  expect(asked.length).toBe(n + 1);
  expect(last().big).toBe(true);
});

test("the view names the browser, the address and View only; Esc closes it and the focus goes back", async () => {
  const opener = document.querySelector<HTMLElement>(".live-tab-thumb")!;
  click(opener);
  expect(view()!.getAttribute("aria-label")).toBe("Browser: Kanban, view only");
  for (const words of ["Browser: Kanban", "en.wikipedia.org/wiki/Kanban", "View only", "live · 0 s ago"]) expect(view()!.textContent).toContain(words);
  act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(view()).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test("a click says view only for 2 s; a drag, whole or zoomed in, doesn't", async () => {
  await enlarge();
  press(100, 200);
  expect(note()).toBe("");
  press(100);
  expect(note()).toBe("View only. The AI is using this browser.");
  pass(1500);
  press(100); // once more: it stays its full time
  pass(1900);
  expect(note()).not.toBe("");
  pass(200);
  expect(note()).toBe("");
  send(img(), "wheel", { ctrlKey: true, deltaY: -50, clientX: 100, clientY: 200 });
  press(100, 200);
  expect(note()).toBe("");
});

test("a trackpad pinch zooms round the pointer, from 100% to 400%, and never the page", async () => {
  await enlarge();
  const at = { clientX: 700, clientY: 160 };
  const before = partUnder(700, 160);
  expect(send(img(), "wheel", { ctrlKey: true, deltaY: -40, ...at })).toBe(false);
  expect(zoom()).toBe("149%");
  expect(stage().scrollLeft).toBeGreaterThan(0);
  expect(partUnder(700, 160)).toEqual(before);
  for (let i = 0; i < 20; i++) send(img(), "wheel", { ctrlKey: true, deltaY: -40, ...at });
  expect(zoom()).toBe("400%");
  expect(partUnder(700, 160)).toEqual(before);
  for (let i = 0; i < 20; i++) send(img(), "wheel", { ctrlKey: true, deltaY: 40, ...at });
  expect(zoom()).toBe("100%");
  // On the bars it does nothing, also not to the page. A plain two-finger scroll is left to the browser.
  expect(send(view()!.querySelector("header")!, "wheel", { ctrlKey: true, deltaY: -40, ...at })).toBe(false);
  expect(zoom()).toBe("100%");
  expect(send(img(), "wheel", { ctrlKey: false, deltaY: -40, ...at })).toBe(true);
});

test("two fingers zoom, and the picture goes along with them", async () => {
  await enlarge();
  const touch = (type: string, xs: number[]) => send(img(), type, { touches: xs.map((x) => ({ clientX: x, clientY: 260, target: img() })) });
  touch("touchstart", [400]);
  touch("touchstart", [400, 600]);
  const part = partUnder(500, 260);
  expect(touch("touchmove", [300, 700])).toBe(false);
  expect(zoom()).toBe("200%");
  expect(partUnder(500, 260)).toEqual(part);
  touch("touchmove", [250, 650]);
  expect(partUnder(450, 260)).toEqual(part);
  touch("touchend", [250]);
  expect(touch("touchmove", [200])).toBe(true); // one finger scrolls by itself
  expect(zoom()).toBe("200%");
  expect(note()).toBe("");
});

test("Safari's trackpad pinch zooms too", async () => {
  await enlarge();
  const at = { clientX: 700, clientY: 160 };
  const part = partUnder(700, 160);
  expect(send(img(), "gesturestart", { scale: 1, ...at })).toBe(false);
  expect(send(img(), "gesturechange", { scale: 2.5, ...at })).toBe(false);
  expect(zoom()).toBe("250%");
  expect(partUnder(700, 160)).toEqual(part);
});

test("a new picture keeps the zoom and the place; Fit shows it whole again", async () => {
  await enlarge();
  send(img(), "wheel", { ctrlKey: true, deltaY: -50, clientX: 700, clientY: 160 });
  const [left, top, src] = [stage().scrollLeft, stage().scrollTop, img().src];
  expect(left).toBeGreaterThan(0);
  pass(1000);
  await last().answer();
  loaded();
  expect(img().src).not.toBe(src);
  expect([zoom(), stage().scrollLeft, stage().scrollTop]).toEqual(["165%", left, top]);
  click(button("Fit"));
  expect(zoom()).toBe("100%");
});

test("a failed picture keeps the last one and says so in the view", async () => {
  await enlarge();
  const src = img().src;
  pass(1000);
  await last().answer({ status: 504, error: "The browser didn't answer." });
  expect(img().src).toBe(src);
  expect(view()!.querySelector(".live-tab-error")!.textContent).toBe("No new picture: The browser didn't answer.");
  pass(7000);
  expect(view()!.textContent).toContain("last picture");
});

test("an empty tab says so, without a zoom", async () => {
  await enlarge();
  pass(1000);
  await last().answer({ page: "about:blank" });
  expect(view()!.textContent).toContain("The task's tab is empty right now.");
  expect(view()!.querySelector(".zoom-bar")).toBeNull();
});

test("the run's end closes the view, and the next run doesn't open it by itself", async () => {
  await enlarge();
  show(false);
  expect(view()).toBeNull();
  const n = asked.length;
  pass(10_000);
  expect(asked.length).toBe(n);
  show();
  await last().answer();
  expect(button("Enlarge")).toBeTruthy();
  expect(view()).toBeNull();
  expect(last().big).toBe(false);
});

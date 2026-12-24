// Making a photo bigger in the photo viewer, in a browser-like page (happy-dom, which has no layout: sizes are given
// by hand). Stepping, Esc and focus are in features/ticket/QuestionPhotos.dom.test.tsx.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PhotoViewer } = await import("./PhotoViewer");

const photos = ["/a.png", "/b.png", "/c.png"];
let unmount: () => void;
function open(names?: string[], list = photos) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => root.render(createElement(PhotoViewer, { photos: list, names, start: 0, onClose: () => {} })));
  unmount = () => act(() => root.unmount());
  load();
}
beforeEach(() => open());
afterEach(() => { unmount(); document.body.innerHTML = ""; });

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
const img = () => dialog().querySelector<HTMLImageElement>(".photo-stage img")!;
const stage = () => img().parentElement!;
const slider = () => dialog().querySelector<HTMLInputElement>("input[type=range]")!;
const zoom = () => Number(slider().value);

/** The photo has loaded: 1200 px wide, shown 400 px wide when whole. */
function load(natural = 1200) {
  const el = img();
  Object.defineProperty(el, "naturalWidth", { value: natural, configurable: true });
  Object.defineProperty(el, "naturalHeight", { value: natural / 2, configurable: true });
  el.getBoundingClientRect = () => new DOMRect(0, 0, 4 * zoom(), 2 * zoom());
  act(() => { el.dispatchEvent(new Event("load")); });
}
function pointer(type: string, x: number, more: PointerEventInit = {}) {
  act(() => { img().dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: 100, button: 0, pointerId: 1, isPrimary: true, pointerType: "mouse", ...more })); });
}
const click = (x: number) => act(() => { img().dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: x, clientY: 100 })); });
function press(from: number, to = from, more: PointerEventInit = {}) {
  pointer("pointerdown", from, more);
  if (to !== from) pointer("pointermove", to, more);
  pointer("pointerup", to, more);
  click(to);
}
function touch(type: "touchstart" | "touchend", xs: number[], changed: number) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const finger = (x: number, i: number) => ({ clientX: x, clientY: 100, identifier: i, target: img() });
  Object.defineProperty(e, "touches", { value: xs.map(finger) });
  Object.defineProperty(e, "changedTouches", { value: [finger(changed, 9)] });
  act(() => { img().dispatchEvent(e); });
}
const swipe = (from: number, to: number) => { touch("touchstart", [from], from); touch("touchend", [], to); };
const key = (k: string, on: HTMLElement = dialog()) => act(() => { on.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const shown = () => img().getAttribute("src");

test("a tap goes to the real size, the next tap back to the whole photo", () => {
  press(100);
  expect(zoom()).toBe(300);
  press(100);
  expect(zoom()).toBe(100);
});

test("a small photo still grows to 200%, a huge one only to 400%", () => {
  load(300);
  press(100);
  expect(zoom()).toBe(200);
  press(100);
  load(9000);
  press(100);
  expect(zoom()).toBe(400);
});

test("a drag is not a tap, whole or enlarged, also when it comes back to where it began", () => {
  press(100, 160);
  expect(zoom()).toBe(100);
  press(100, 103); // a hand that shakes a little
  expect(zoom()).toBe(300);
  press(100, 160);
  expect(zoom()).toBe(300);
  pointer("pointerdown", 100);
  pointer("pointermove", 180);
  pointer("pointermove", 100);
  click(100);
  expect(zoom()).toBe(300);
});

test("a second finger makes it no tap", () => {
  pointer("pointerdown", 100, { pointerType: "touch" });
  pointer("pointerdown", 200, { pointerType: "touch", pointerId: 2, isPrimary: false });
  click(100);
  expect(zoom()).toBe(100);
});

test("while enlarged a swipe and the arrow keys never change the photo; the arrow keys move it", () => {
  press(100);
  swipe(300, 100);
  expect(shown()).toBe("/a.png");
  stage().scrollLeft = 200;
  stage().scrollTop = 200;
  key("ArrowRight");
  expect(stage().scrollLeft).toBeGreaterThan(200);
  key("ArrowUp");
  expect(stage().scrollTop).toBeLessThan(200);
  expect(shown()).toBe("/a.png");
  press(100);
  swipe(300, 100);
  expect(shown()).toBe("/b.png");
});

test("two fingers never count as a swipe, whichever leaves first", () => {
  touch("touchstart", [300], 300);
  touch("touchstart", [300, 200], 200);
  touch("touchend", [200], 100);
  touch("touchend", [], 20);
  expect(shown()).toBe("/a.png");
});

test("the next photo starts whole", () => {
  press(100);
  act(() => { dialog().querySelector<HTMLElement>(".photo-nav.next")!.click(); });
  expect([shown(), zoom()]).toEqual(["/b.png", 100]);
  load();
  press(100);
  expect(zoom()).toBe(300);
});

test("arrow keys on the slider belong to the slider", () => {
  key("ArrowRight", slider());
  expect(shown()).toBe("/a.png");
});

test("the title is the file's name with its place, else the photo's number", () => {
  const head = () => dialog().querySelector(".modal-head")!.textContent;
  expect(head()).toContain("Photo 1 of 3");
  unmount();
  open(["before.png", "after.png", "c.png"]);
  key("ArrowRight");
  expect(dialog().querySelector("h3")!.textContent).toBe("after.png");
  expect(head()).toContain("2 of 3");
  expect(img().alt).toBe("after.png");
  unmount();
  open(["only.png"], ["/a.png"]);
  expect(dialog().querySelector("h3")!.textContent).toBe("only.png");
  expect(head()).not.toContain("1 of 1");
});

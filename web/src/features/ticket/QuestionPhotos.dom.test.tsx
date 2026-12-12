// The photo viewer in a browser-like page (happy-dom): Esc and the arrow keys, a swipe, focus back on the thumbnail
// that opened it, and closing it keeps the form's picks. React and the components load after the page exists
// (react-dom reads `window` when it loads), so they are imported below, not at the top.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
// Nothing here talks to a board: a request (the form asks for the AI's name) gets an empty answer.
globalThis.fetch = (async () => new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

// The form pulls in the PDF viewer, whose worker is a Vite `?url` import Bun can't load.
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuestionPhotos } = await import("./QuestionPhotos");
const { QuestionsForm } = await import("./QuestionsForm");

const pics = (n: number) => Array.from({ length: n }, (_, i) => `/api/attachments/${String(i).padStart(32, "0")}.png`);

let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
  document.body.innerHTML = "";
});

function render(el: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(el));
  unmount = () => act(() => root.unmount());
  return host;
}

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const title = () => dialog()?.querySelector("h3")?.textContent ?? null;
const shown = () => dialog()?.querySelector<HTMLImageElement>(".photo-stage img")?.getAttribute("src");
const thumb = (i: number) => document.querySelectorAll<HTMLButtonElement>(".qthumb")[i];
const key = (target: EventTarget, k: string) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const click = (el: HTMLElement) => act(() => { el.click(); });

/** A touch with one finger at `x` (React reads `touches` and `changedTouches` off the native event). */
function touch(el: HTMLElement, type: "touchstart" | "touchend", x: number, y = 100) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const list = [{ clientX: x, clientY: y, identifier: 1, target: el }];
  Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : list });
  Object.defineProperty(e, "changedTouches", { value: list });
  act(() => { el.dispatchEvent(e); });
}

test("the arrow keys step through the photos and wrap round; Esc closes and focus goes back to the thumbnail", () => {
  const photos = pics(3);
  render(createElement(QuestionPhotos, { photos }));
  thumb(1).focus();
  click(thumb(1));
  expect(title()).toBe("Photo 2 of 3");
  expect(shown()).toBe(photos[1]);
  expect(dialog()!.contains(document.activeElement)).toBe(true);
  key(dialog()!, "ArrowRight");
  expect(title()).toBe("Photo 3 of 3");
  key(dialog()!, "ArrowRight");
  expect([title(), shown()]).toEqual(["Photo 1 of 3", photos[0]]);
  key(dialog()!, "ArrowLeft");
  expect(title()).toBe("Photo 3 of 3");
  // ⌘← is the browser's, not the viewer's.
  act(() => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", metaKey: true, bubbles: true })); });
  expect(title()).toBe("Photo 3 of 3");
  key(document.activeElement ?? document.body, "Escape");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(thumb(1));
});

test("the buttons step too, and the close button closes back to the same thumbnail", () => {
  render(createElement(QuestionPhotos, { photos: pics(2) }));
  thumb(0).focus();
  click(thumb(0));
  click(dialog()!.querySelector<HTMLElement>(".photo-nav.next")!);
  expect(title()).toBe("Photo 2 of 2");
  click(dialog()!.querySelector<HTMLElement>(".photo-nav.prev")!);
  expect(title()).toBe("Photo 1 of 2");
  click(dialog()!.querySelector<HTMLElement>("[aria-label=Close]")!);
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(thumb(0));
});

test("a swipe left shows the next photo, right the previous; a short or up-and-down one does nothing", () => {
  render(createElement(QuestionPhotos, { photos: pics(3) }));
  click(thumb(0));
  const stage = () => dialog()!.querySelector<HTMLElement>(".photo-stage")!;
  touch(stage(), "touchstart", 300);
  touch(stage(), "touchend", 150);
  expect(title()).toBe("Photo 2 of 3");
  touch(stage(), "touchstart", 100);
  touch(stage(), "touchend", 250);
  expect(title()).toBe("Photo 1 of 3");
  touch(stage(), "touchstart", 100);
  touch(stage(), "touchend", 120);
  expect(title()).toBe("Photo 1 of 3");
  touch(stage(), "touchstart", 100, 100);
  touch(stage(), "touchend", 160, 300);
  expect(title()).toBe("Photo 1 of 3");
});

test("one photo: no previous or next, and the arrow keys do nothing", () => {
  render(createElement(QuestionPhotos, { photos: pics(1) }));
  click(thumb(0));
  expect(title()).toBe("Photo");
  expect(dialog()!.querySelector(".photo-nav")).toBeNull();
  key(dialog()!, "ArrowRight");
  expect(title()).toBe("Photo");
});

test("closing the viewer keeps the form's picks, and its keys never reach the form", async () => {
  const questions = [{
    question: "Which shirts?",
    images: pics(2),
    // Pick any: a tap picks without sending (a single pick-one question sends on the tap).
    multiSelect: true,
    options: [{ label: "Red", recommended: true }, { label: "Blue", recommended: false }],
  }];
  // The form loads the saved bot names when it opens: wait for that inside act.
  await act(async () => {
    render(createElement(QuestionsForm, { questions, answered: false, disabled: false, onSubmit: () => {} }));
    await new Promise((r) => setTimeout(r, 10));
  });
  const option = (label: string) => [...document.querySelectorAll<HTMLElement>(".qopt")].find((b) => b.textContent?.includes(label))!;
  // The recommended option starts picked: swap it for the other one.
  click(option("Red"));
  click(option("Blue"));
  expect(option("Red").getAttribute("aria-checked")).toBe("false");
  expect(option("Blue").getAttribute("aria-checked")).toBe("true");
  thumb(1).focus();
  click(thumb(1));
  expect(title()).toBe("Photo 2 of 2");
  // "1" toggles the first option in the form; inside the viewer it must not.
  key(dialog()!, "1");
  key(document.activeElement ?? document.body, "Escape");
  expect(dialog()).toBeNull();
  expect(option("Blue").getAttribute("aria-checked")).toBe("true");
  expect(option("Red").getAttribute("aria-checked")).toBe("false");
  expect(document.activeElement).toBe(thumb(1));
});

test("each question shows only its own photos: Next and Back after a question with Details", async () => {
  const [a, b, c] = [pics(2), pics(6).slice(2), pics(8).slice(6)];
  const questions = [
    { question: "First?", context: "Some background.", images: a, multiSelect: true, options: [{ label: "A", recommended: true }, { label: "B" }] },
    { question: "Second?", images: b, multiSelect: true, options: [{ label: "C", recommended: true }, { label: "D" }] },
    { question: "Third?", context: "More background.", images: c, multiSelect: true, options: [{ label: "E", recommended: true }, { label: "F" }] },
  ];
  await act(async () => {
    render(createElement(QuestionsForm, { questions, answered: false, disabled: false, onSubmit: () => {} }));
    await new Promise((r) => setTimeout(r, 10));
  });
  const srcs = () => [...document.querySelectorAll<HTMLImageElement>(".qthumb img")].map((i) => i.getAttribute("src"));
  const rows = () => document.querySelectorAll(".qphotos").length;
  const button = (cls: string) => document.querySelector<HTMLButtonElement>(`.${cls}`)!;
  expect(srcs()).toEqual(a);
  click(button("qmain"));
  expect(rows()).toBe(1);
  expect(srcs()).toEqual(b);
  click(button("qmain"));
  expect(srcs()).toEqual(c);
  click(button("qback"));
  expect(srcs()).toEqual(b);
  click(button("qback"));
  expect(rows()).toBe(1);
  expect(srcs()).toEqual(a);
  click(button("qmain"));
  expect(srcs()).toEqual(b);
});

// The mockup pop-up of a questions form in a browser-like page (happy-dom): the arrows' order, the pick button's rules,
// closing it (also with Escape from inside the frame) and what the form keeps.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuestionsForm } = await import("./QuestionsForm");
const { FRAME_CLOSE, forPopup } = await import("../files/Outputs");

type Q = Parameters<typeof QuestionsForm>[0]["questions"][number];
const design: Q = { question: "Which design?", multiSelect: false, options: [
  { label: "None" }, { label: "a: line", mockup: "a.html" }, { label: "b: mark", mockup: "b.html" }, { label: "Later" }, { label: "c: card", mockup: "c.html" },
] };
const where: Q = { question: "Where?", multiSelect: false, options: [{ label: "Office" }, { label: "Home" }] };

let root: ReturnType<typeof createRoot>;
beforeEach(() => { window.happyDOM.setInnerWidth(1280); });
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

async function mount(questions: Q[], opts: { onSubmit?: (t: string) => unknown; load?: (m: string) => Promise<string> } = {}) {
  const onSubmit = mock((t: string) => opts.onSubmit?.(t) as Promise<unknown> | void);
  const loadMockup = mock(opts.load ?? (async (m: string) => `<p>${m}</p>`));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(QuestionsForm, { questions, answered: false, disabled: false, onSubmit, loadMockup })));
  return { onSubmit, loadMockup };
}
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const title = () => dialog()?.querySelector("h3")?.textContent;
const frame = () => dialog()?.querySelector("iframe") ?? null;
const use = () => dialog()!.querySelector<HTMLButtonElement>(".output-use")!;
const count = () => dialog()!.querySelector(".output-flip-count")?.textContent;
const click = (el: HTMLElement) => act(async () => { el.click(); });
const preview = (i: number) => click(document.querySelectorAll<HTMLElement>(".qpreview")[i]);
const flip = (name: string) => click(dialog()!.querySelector<HTMLElement>(`[aria-label="${name} design"]`)!);
const picked = () => [...document.querySelectorAll(".qopt.on .qlabel")].map((e) => e.textContent);
const type = (text: string, el = document.querySelector<HTMLTextAreaElement>(".qother")!) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const remark = () => dialog()!.querySelector<HTMLTextAreaElement>(".mock-say .qother")!;
const key = (el: HTMLElement, name: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
const message = (data: unknown, source: unknown) => act(async () => {
  const e = new Event("message");
  Object.assign(e, { data });
  Object.defineProperty(e, "source", { value: source });
  window.dispatchEvent(e);
});

test("the arrows go through the options that have a mockup, in order, and wrap round", async () => {
  await mount([design, where]);
  await preview(1);
  expect([title(), count()]).toEqual(["b: mark", "2 of 3"]);
  expect(frame()!.getAttribute("srcdoc")).toContain("<p>b.html</p>");
  expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
  const first = frame();
  await flip("Next");
  expect([title(), count()]).toEqual(["c: card", "3 of 3"]);
  expect(frame()).not.toBe(first); // a new frame, so browser Back closes the pop-up
  await flip("Next");
  expect(title()).toBe("a: line");
  await flip("Previous");
  expect(title()).toBe("c: card");
});

test("one mockup: no arrows and no count", async () => {
  await mount([{ ...design, options: design.options.slice(0, 2) }, where]);
  await preview(0);
  expect(dialog()!.querySelectorAll(".output-flip").length).toBe(0);
  expect(count()).toBeUndefined();
});

test("several questions: Use this design picks, closes and sends nothing; the picked one says Picked", async () => {
  const { onSubmit } = await mount([design, where]);
  await preview(0);
  await flip("Next");
  expect(use().textContent).toBe("Use this design");
  await click(use());
  expect(dialog()).toBeNull();
  expect(picked()).toEqual(["b: mark"]);
  expect(onSubmit).not.toHaveBeenCalled();
  await preview(1);
  expect(use().textContent).toBe(" Picked");
});

test("on the phone a pick moves on to the next question", async () => {
  window.happyDOM.setInnerWidth(390);
  await mount([design, where]);
  await preview(0);
  expect(dialog()!.querySelector("[aria-label='Open in new tab']")).toBeNull();
  await click(use());
  await act(async () => { await Bun.sleep(300); });
  expect(document.querySelector(".qquestion")!.textContent).toBe("Where?");
});

test("one question: Send this answer sends once, and a failed send keeps the form and the pick", async () => {
  let fail = () => {};
  const { onSubmit } = await mount([design], { onSubmit: () => new Promise((_, no) => { fail = () => no(new Error("offline")); }) });
  await preview(1);
  expect(use().textContent).toBe("Send this answer");
  const button = use();
  await act(async () => { button.click(); button.click(); });
  expect(dialog()).toBeNull();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  expect(onSubmit.mock.calls[0][0]).toContain("b: mark");
  // While it sends, the pop-up can't send again.
  await preview(2);
  expect(use().disabled).toBe(true);
  await act(async () => { fail(); });
  expect(picked()).toEqual(["b: mark"]);
  expect(use().disabled).toBe(false);
  // The picked option isn't answered yet: its button still says what a tap does.
  await flip("Previous");
  expect(use().textContent).toBe("Send this answer");
});

test("one question with typed text: it picks and returns, and sends nothing", async () => {
  const { onSubmit } = await mount([design]);
  await type("my own");
  await preview(0);
  expect(use().textContent).toBe("Use this design");
  await click(use());
  expect(dialog()).toBeNull();
  expect(picked()).toEqual(["a: line"]);
  expect(onSubmit).not.toHaveBeenCalled();
});

test("What should change?: the words are the form's own answer, stay on the next design, and go with the pick", async () => {
  const { onSubmit } = await mount([design]);
  await preview(0);
  await type("Less brown", remark());
  expect(document.querySelector<HTMLTextAreaElement>(".qopts .qother")!.value).toBe("Less brown");
  await flip("Next");
  expect(remark().value).toBe("Less brown");
  // The arrows move in the words, not to another design.
  await key(remark(), "ArrowLeft");
  expect(title()).toBe("b: mark");
  // Words stand there now, so the pick doesn't send the form.
  await click(use());
  expect([dialog(), picked(), onSubmit.mock.calls.length]).toEqual([null, ["b: mark"], 0]);
  // Already picked: a tap says yes to it, and doesn't take it off again.
  await preview(1);
  expect(remark().value).toBe("Less brown");
  await click(use());
  expect([dialog(), picked()]).toEqual([null, ["b: mark"]]);
  await click(document.querySelector<HTMLElement>(".qmain")!);
  expect(onSubmit.mock.calls[0][0]).toContain("b: mark");
  expect(onSubmit.mock.calls[0][0]).toContain("Less brown");
});

test("Enter in the box goes back to the form with the words and sends nothing", async () => {
  const { onSubmit } = await mount([design]);
  await preview(0);
  await type("Less brown", remark());
  await key(remark(), "Enter");
  expect(dialog()).toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>(".qother")!.value).toBe("Less brown");
  expect(onSubmit).not.toHaveBeenCalled();
});

test("pick any: the button adds and removes the shown option", async () => {
  const { onSubmit } = await mount([{ ...design, multiSelect: true }]);
  const before = picked();
  await preview(1);
  await click(use());
  expect(picked()).toEqual([...before, "b: mark"]);
  await preview(1);
  expect(use().textContent).toBe(" Picked");
  await click(use());
  expect(picked()).toEqual(before);
  expect(onSubmit).not.toHaveBeenCalled();
});

test("Escape closes it from the board and from inside the frame, and the form keeps the typed text", async () => {
  await mount([design, where]);
  await type("my own");
  await preview(0);
  await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(dialog()).toBeNull();
  await preview(0);
  expect(frame()!.getAttribute("srcdoc")).toContain(FRAME_CLOSE);
  await message("pick", frame()!.contentWindow);
  await message({ type: FRAME_CLOSE }, frame()!.contentWindow);
  await message(FRAME_CLOSE, window);
  expect(dialog()).not.toBeNull();
  await message(FRAME_CLOSE, frame()!.contentWindow);
  expect(dialog()).toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>(".qother")!.value).toBe("my own");
});

test("number keys in the pop-up don't pick in the form", async () => {
  await mount([design, where]);
  const before = picked();
  await preview(0);
  await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "3", bubbles: true, cancelable: true })); });
  expect(picked()).toEqual(before);
});

test("a mockup that is loading or missing says so, and the arrows and Close still work", async () => {
  await mount([design, where], { load: (m) => (m === "a.html" ? new Promise(() => {}) : m === "b.html" ? Promise.reject(new Error("404 Not Found")) : Promise.resolve("ok")) });
  await preview(0);
  expect(dialog()!.querySelector("[role=status]")!.textContent).toBe("Loading the mockup…");
  await flip("Next");
  expect(dialog()!.querySelector("[role=status]")!.textContent).toBe("This mockup couldn't be loaded: 404 Not Found");
  await flip("Next");
  expect(frame()).not.toBeNull();
  await click(dialog()!.querySelector<HTMLElement>("[aria-label=Close]")!);
  expect(dialog()).toBeNull();
});

test("a # link inside a mockup scrolls to its place instead of loading the board in the frame", () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const scripts = [...forPopup("").matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const page = document.body.appendChild(document.createElement("div"));
  page.innerHTML = `<a id="go" href="#low">Go</a><a id="out" href="https://example.com/">Out</a><p id="low">Low</p>`;
  const scrolled = mock(() => {});
  page.querySelector<HTMLElement>("#low")!.scrollIntoView = scrolled;
  const handlers: ((e: Event) => void)[] = [];
  // Only the last script (ours), its listeners kept here so they don't stay on the test's window.
  new Function("addEventListener", "parent", scripts.at(-1)![1])((type: string, fn: (e: Event) => void) => { if (type === "click") handlers.push(fn); }, window);
  const tap = (id: string) => {
    const e = new MouseEvent("click", { bubbles: true, cancelable: true });
    Object.defineProperty(e, "target", { value: page.querySelector(id) });
    handlers.forEach((fn) => fn(e));
    return e.defaultPrevented;
  };
  expect(tap("#go")).toBe(true);
  expect(scrolled).toHaveBeenCalledTimes(1);
  expect(tap("#out")).toBe(false);
});

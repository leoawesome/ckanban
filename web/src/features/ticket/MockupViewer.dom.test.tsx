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

async function mount(questions: Q[], opts: { onSubmit?: (t: string) => unknown; load?: (m: string) => Promise<string>; storageKey?: string } = {}) {
  const onSubmit = mock((t: string) => opts.onSubmit?.(t) as Promise<unknown> | void);
  const loadMockup = mock(opts.load ?? (async (m: string) => `<p>${m}</p>`));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(QuestionsForm, { questions, answered: false, disabled: false, onSubmit, loadMockup, storageKey: opts.storageKey })));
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

// Words written on the design the form has picked are a note to it: the pick stays. On another design they stand alone.
const layout: Q = { question: "Which layout?", multiSelect: false, options: [{ label: "A", mockup: "a.html", recommended: true }, { label: "B", mockup: "b.html" }] };
const closeIt = () => click(dialog()!.querySelector<HTMLElement>("[aria-label=Close]")!);
/** The picked options, without the "Recommended" beside one. */
const chosen = () => picked().map((t) => t!.replace("Recommended", ""));
const main = () => click(document.querySelector<HTMLElement>(".qmain")!);
const own = () => document.querySelector<HTMLTextAreaElement>(".qopts .qother")!;
const review = () => [...document.querySelectorAll(".qsummary li > span, .qcheck-a")].map((e) => e.textContent);
/** A tap on a heading of the shown design, and a comment on it. */
const comment = async (note: string) => {
  await message({ ck: "ck-comments", type: "pick", part: { kind: "heading", words: "Spring", near: "", selector: "h1", key: "h1|Spring" }, rect: { x: 0, y: 0, w: 10, h: 10 } }, frame()!.contentWindow);
  await type(note, document.querySelector<HTMLTextAreaElement>(".mc-note")!);
  await click([...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === "Add comment")!);
};
const LINE = "1. On `mockups/a.html`, heading `Spring` (`h1`): Smaller";

for (const width of [1280, 390]) {
  test(`words on the picked design keep the pick, in Review and in the message (${width}px)`, async () => {
    window.happyDOM.setInnerWidth(width);
    const { onSubmit } = await mount([layout, where]);
    await preview(0);
    expect(use().textContent).toBe(" Picked");
    await type("Make the heading a bit smaller", remark());
    expect(use().textContent).toBe(" Picked");
    await closeIt();
    expect(chosen()).toEqual(["A"]);
    await main();
    await main();
    expect(review()[0]).toBe("A; Make the heading a bit smaller");
    expect(onSubmit).not.toHaveBeenCalled();
    await main();
    expect(onSubmit.mock.calls[0][0]).toContain("- Which layout? → A; Make the heading a bit smaller");
  });
}

test("a numbered comment on the picked design keeps the pick, also once it is taken out again", async () => {
  await mount([layout, where]);
  await preview(0);
  await comment("Smaller");
  expect([remark().value, use().textContent]).toEqual([LINE, " Picked"]);
  await type("", remark());
  await closeIt();
  expect([own().value, chosen()]).toEqual(["", ["A"]]);
});

test("one question: words on the design it starts with keep it, and only its button sends", async () => {
  const { onSubmit } = await mount([layout]);
  await preview(0);
  await type("Smaller", remark());
  await key(remark(), "Enter");
  expect([dialog(), chosen(), onSubmit.mock.calls.length]).toEqual([null, ["A"], 0]);
  await main();
  expect(onSubmit.mock.calls).toEqual([["My answers:\n- Which layout? → A; Smaller"]]);
});

test("words or a comment on another design than the picked one stand alone", async () => {
  await mount([layout, where]);
  await preview(0);
  await flip("Next");
  await type("Too busy", remark());
  expect(use().textContent).toBe("Use this design");
  await closeIt();
  expect([chosen(), own().value]).toEqual([[], "Too busy"]);
  act(() => root.unmount());
  await mount([layout, where]);
  await preview(1);
  await comment("Too busy");
  await closeIt();
  expect(chosen()).toEqual([]);
});

test("spaces in the window make no pick, and the form's own box still takes a filled-in one away", async () => {
  await mount([layout, where]);
  await preview(0);
  await type("  ", remark());
  await closeIt();
  expect(chosen()).toEqual(["A"]);
  await type("Something else", own());
  expect(chosen()).toEqual([]);
});

test("words written on the picked design, then taken out: it stays picked", async () => {
  await mount([layout, where]);
  await preview(0);
  await type("Smaller", remark());
  await type("", remark());
  await closeIt();
  expect([chosen(), own().placeholder]).toEqual([["A"], "Add a note to your pick"]);
});

// Words on a design that isn't the picked one go out with its name in front, as the form shows it; they still pick nothing.
const vases: Q = { question: "Which design?", multiSelect: false, options: [{ label: "a: vase wall", mockup: "a.html", recommended: true }, { label: "b: shelf of vases", mockup: "b.html" }] };
const PRICE = "Put the price at the top";
const ON_B = `On "b: shelf of vases": ${PRICE}`;
/** On to Review, what it says there, then Send and the answer in the message. */
const sentAnswer = async (onSubmit: { mock: { calls: unknown[][] } }) => {
  await main();
  await main();
  const says = review()[0];
  await main();
  return [says, (onSubmit.mock.calls[0][0] as string).split("\n").find((l) => l.startsWith("- Which design?"))!.slice("- Which design? → ".length)];
};

for (const width of [1280, 390]) {
  test(`words on the design that isn't picked name it, in Review and in the message, and pick nothing (${width}px)`, async () => {
    window.happyDOM.setInnerWidth(width);
    const { onSubmit } = await mount([vases, where]);
    await preview(1);
    await type(PRICE, remark());
    await closeIt();
    expect([chosen(), own().value]).toEqual([[], PRICE]);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(await sentAnswer(onSubmit)).toEqual([ON_B, ON_B]);
  });
}

test("words on the first design, then Use this design on the second: the words keep the first one's name", async () => {
  const { onSubmit } = await mount([vases, where]);
  await preview(0);
  await type(PRICE, remark());
  await flip("Next");
  await click(use());
  expect(chosen()).toEqual(["b: shelf of vases"]);
  const says = `b: shelf of vases; On "a: vase wall": ${PRICE}`;
  expect(await sentAnswer(onSubmit)).toEqual([says, `${says} (not your pick: a: vase wall)`]);
});

test("words on both designs name both", async () => {
  const { onSubmit } = await mount([vases, where]);
  await preview(1);
  await type(PRICE, remark());
  await flip("Next");
  await type(`${PRICE}, please`, remark());
  await closeIt();
  const says = `On "b: shelf of vases" and "a: vase wall": ${PRICE}, please`;
  expect(await sentAnswer(onSubmit)).toEqual([says, says]);
});

test("words taken out again, then others in the form's own box: no name", async () => {
  const { onSubmit } = await mount([vases, where]);
  await preview(1);
  await type(PRICE, remark());
  await type("", remark());
  await closeIt();
  await type("Something else", own());
  expect(await sentAnswer(onSubmit)).toEqual(["Something else", "Something else"]);
});

test("more words in the form's own box, and a reload, keep the name", async () => {
  const storageKey = "ckanban.qform.t.about";
  await mount([vases, where], { storageKey });
  await preview(1);
  await type(PRICE, remark());
  await closeIt();
  await type(`${PRICE}, bigger`, own());
  act(() => root.unmount());
  const { onSubmit } = await mount([vases, where], { storageKey });
  expect(own().value).toBe(`${PRICE}, bigger`);
  expect(await sentAnswer(onSubmit)).toEqual([`${ON_B}, bigger`, `${ON_B}, bigger`]);
  localStorage.clear();
});

test("pick any: words on a design that isn't among the picks name it", async () => {
  const { onSubmit } = await mount([{ ...vases, multiSelect: true }, where]);
  await preview(1);
  await type(PRICE, remark());
  await closeIt();
  expect(chosen()).toEqual(["a: vase wall"]);
  const says = `a: vase wall; ${ON_B}`;
  expect(await sentAnswer(onSubmit)).toEqual([says, says]);
});

test("a numbered comment alone names its file already: no name in front", async () => {
  const { onSubmit } = await mount([vases, where]);
  await preview(0);
  await comment("Smaller");
  await flip("Next");
  await type(`${LINE}\nx`, remark());
  await type(LINE, remark());
  await click(use());
  expect((await sentAnswer(onSubmit))[0]).toBe(`b: shelf of vases; ${LINE}`);
});

// The script that fits a drawing to the preview, run on a page whose sizes are given here (happy-dom lays nothing out).
function fitted(html: string, boxes: Record<string, [left: number, width: number]>, page = { shown: 390, wide: 390 }) {
  const doc = document.implementation.createHTMLDocument("");
  doc.body.innerHTML = html;
  const d = doc.documentElement;
  Object.defineProperty(d, "clientWidth", { value: page.shown });
  Object.defineProperty(d, "scrollWidth", { get: () => Math.max(page.wide, parseFloat(d.style.minWidth) || 0) });
  for (const el of doc.body.querySelectorAll<HTMLElement>("*")) {
    el.getBoundingClientRect = () => {
      const [left, width] = boxes[el.id] ?? [0, page.shown];
      return { left, width, right: left + width } as DOMRect;
    };
  }
  const script = forPopup("").match(/<script>([\s\S]*?)<\/script>/)![1];
  const clicks: (() => void)[] = [];
  const run = new Function("document", "window", "getComputedStyle", "addEventListener", "setTimeout", "clearTimeout", script);
  run(doc, { scrollTo() {}, scrollY: 0 }, (el: HTMLElement) => ({ overflowX: el.style.overflowX || el.style.overflow || "visible", transform: el.style.transform || "none", translate: "none" }),
    (type: string, fn: () => void) => { if (type === "click") clicks.push(fn); }, (fn: () => void) => fn(), () => {});
  return { zoom: () => d.style.zoom || "1", click: () => clicks.forEach((fn) => fn()), boxes };
}

for (const how of ["auto", "scroll", "hidden", "clip"]) {
  test(`sliding a row (overflow ${how}) inside a drawing doesn't zoom the preview out`, () => {
    const f = fitted(`<div id="row" style="overflow-x:${how}"><div id="track"><p id="card"></p></div></div>`, { track: [0, 1680], card: [0, 200] });
    expect(f.zoom()).toBe("1");
    for (let i = 1; i <= 4; i++) {
      f.boxes.track = [-210 * i, 1680];
      f.boxes.card = [-210 * i, 200];
      f.click();
      expect(f.zoom()).toBe("1");
    }
  });
}

test("a drawing cut off on the left still zooms out to fit, also after a click changes its layout", () => {
  const f = fitted(`<div id="wide"></div>`, { wide: [0, 390] });
  expect(f.zoom()).toBe("1");
  f.boxes.wide = [-65, 520];
  f.click();
  expect(Number(f.zoom())).toBeLessThan(1);
});

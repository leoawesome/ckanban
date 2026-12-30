// Words selected in an answer and the "Add to Chat" button (happy-dom): what may be asked about, what the button does to the
// draft, and that the selection stays. Where the button stands needs a real browser.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let small = false;
window.matchMedia = ((q: string) => ({ get matches() { return small && q.includes("max-width"); }, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

const { act, createElement, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AskAbout } = await import("./AskAbout");
const { addQuote, quoteOf } = await import("./askQuote");

let root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

const LOG = `
  <div class="reply-text" id="a"><div class="md"><p>The oven is broken.</p><p>Call the shop.</p><div class="code-block"><pre>npm test</pre><button class="code-copy">Copy text</button></div><p>After the code.</p></div></div>
  <div class="reply-text" id="b"><div class="md"><p>Second answer here.</p></div></div>
  <div class="conv-msg user" id="me"><div class="md"><p>My own words.</p></div></div>
  <div class="reply-text" id="c"><div class="md"><p>Send this:</p><div class="draft-card"><div class="draft-head"><span>Draft</span><button>Copy</button></div><blockquote><p>Dear shop, hello.</p><p>Bye now.</p></blockquote></div></div></div>
  <div class="reply-text writing" id="w"><div class="md"><p>Still being written.</p></div></div>
  <div class="guest-bubble" id="g"><div class="md"><p>A visitor answered.</p></div></div>`;

let draftNow = "";
let typeInto: (text: string) => void;
function Page({ start }: { start: string }) {
  const log = useRef<HTMLDivElement>(null), box = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(start);
  draftNow = draft;
  typeInto = setDraft;
  return createElement("div", null,
    createElement("div", { ref: log, id: "log", dangerouslySetInnerHTML: { __html: LOG } }),
    createElement(AskAbout, { log, box, setDraft }),
    createElement("textarea", { ref: box, value: draft, onChange: () => {} }));
}

const show = (start = "") => act(() => root.render(createElement(Page, { start })));
beforeEach(() => {
  small = false;
  act(() => root.unmount());
  document.body.innerHTML = "<div></div>";
  root = createRoot(document.body.firstElementChild!);
  document.getSelection()!.removeAllRanges();
  show();
});
const words = (sel: string) => document.querySelector(sel)!.firstChild!;
const rest = () => act(() => new Promise<void>((r) => setTimeout(r, 180)));
async function select(from: Node, a: number, to: Node, b: number) {
  document.getSelection()!.setBaseAndExtent(from, a, to, b);
  document.dispatchEvent(new Event("selectionchange"));
  await rest();
}
const ask = () => document.querySelector<HTMLButtonElement>(".ask-btn");
const press = (key: string) => act(() => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

test("Add to Chat quotes the words under what is typed, puts the cursor under the quote, and a second one adds up", async () => {
  await act(() => root.unmount());
  root = createRoot(document.body.firstElementChild!);
  show("Hello");
  await select(words("#a p"), 4, words("#a p"), 18);
  expect(ask()!.textContent).toBe("Add to Chat");
  await act(async () => { ask()!.click(); await new Promise((r) => requestAnimationFrame(() => r(null))); });
  expect(draftNow).toBe("Hello\n\n> oven is broken\n\n");
  const box = document.querySelector("textarea")!;
  expect(document.activeElement).toBe(box);
  expect(box.selectionStart).toBe(draftNow.length);
  expect(!!ask()).toBe(false);
  await select(words("#b p"), 0, words("#b p"), 13);
  act(() => ask()!.click());
  expect(draftNow).toBe("Hello\n\n> oven is broken\n\n> Second answer\n\n");
});

test("only words of one finished answer, inside one box or outside all, and three letters or more", async () => {
  const p = (s: string, n = 0) => document.querySelectorAll(`${s} p`)[n].firstChild!;
  await select(p("#a"), 0, p("#a", 1), 8);
  expect(ask()).not.toBeNull(); // over several paragraphs
  await select(p("#g"), 0, p("#g"), 9);
  expect(ask()).not.toBeNull(); // a visitor's answer
  await select(p("#a"), 0, p("#b"), 6);
  expect(ask()).toBeNull(); // two answers
  await select(p("#me"), 0, p("#me"), 8);
  expect(ask()).toBeNull(); // the person's own message
  await select(words("#a pre"), 0, words("#a pre"), 8);
  expect(ask()).not.toBeNull(); // in a code box
  await select(words("#a pre"), 0, words("#a button"), 4);
  expect(ask()).toBeNull(); // with its Copy button
  await select(words("#a pre"), 0, p("#a", 2), 5);
  expect(ask()).toBeNull(); // from a code box into the answer
  await select(p("#a", 1), 0, p("#a", 2), 5);
  expect(ask()).toBeNull(); // over a code box
  await select(p("#c", 1), 0, p("#c", 2), 3);
  expect(ask()).not.toBeNull(); // in a drafted message, over its paragraphs
  await select(p("#c"), 0, p("#c", 1), 4);
  expect(ask()).toBeNull(); // from the answer into the draft
  await select(words("#c .draft-head span"), 0, p("#c", 1), 4);
  expect(ask()).toBeNull(); // with the draft's head
  await select(p("#w"), 0, p("#w"), 9);
  expect(ask()).toBeNull(); // still being written
  await select(p("#a"), 3, p("#a"), 6);
  expect(ask()).toBeNull(); // " ov": two letters
  await select(p("#a"), 4, p("#a"), 7);
  expect(ask()).not.toBeNull(); // "ove"
});

test("a triple click on an answer's last line also touches the next message and still counts", async () => {
  await select(words("#b p"), 0, document.querySelector("#me p")!, 0);
  expect(ask()).not.toBeNull();
});

test("Escape, scrolling and a press elsewhere take the button away and leave the selection", async () => {
  const kept = () => expect(document.getSelection()!.toString()).toBe("Second answer");
  for (const away of [
    () => press("Escape"),
    () => act(() => { document.querySelector("#log")!.dispatchEvent(new Event("scroll")); }),
    () => act(() => { document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); document.body.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); }),
  ]) {
    await select(words("#b p"), 0, words("#b p"), 13);
    expect(ask()).not.toBeNull();
    away();
    await rest();
    expect(!!ask()).toBe(false);
    kept();
  }
});

test("Tab reaches the button, copying leaves it, and Escape there keeps the selection", async () => {
  await select(words("#b p"), 0, words("#b p"), 13);
  press("Tab");
  expect(document.activeElement).toBe(ask());
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "c", metaKey: true, bubbles: true })); });
  expect(ask()).not.toBeNull();
  press("Escape");
  expect(!!ask()).toBe(false);
  expect(document.getSelection()!.toString()).toBe("Second answer");
});

async function onPhone(start = "") {
  act(() => root.unmount());
  small = true;
  root = createRoot(document.body.firstElementChild!);
  show(start);
}
const pointer = (el: Element, type: string) => act(() => { el.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerType: "touch" })); });

test("phone: two places, each asked, give both quotes with what was typed between them", async () => {
  await onPhone();
  await select(words("#a p"), 4, words("#a p"), 18);
  expect(ask()!.className).toContain("above-box");
  await act(async () => { ask()!.click(); await new Promise((r) => requestAnimationFrame(() => r(null))); });
  const box = document.querySelector("textarea")!;
  expect(document.activeElement).toBe(box);
  expect(box.selectionStart).toBe(draftNow.length);
  expect(ask()).toBeNull();
  act(() => typeInto(`${draftNow}Which part?`));
  await select(words("#b p"), 0, words("#b p"), 13);
  await act(async () => { ask()!.click(); });
  expect(draftNow).toBe("> oven is broken\n\nWhich part?\n\n> Second answer\n\n");
});

test("phone: a touch that clears the selection still asks about the words", async () => {
  await onPhone();
  await select(words("#b p"), 0, words("#b p"), 13);
  pointer(ask()!, "pointerdown");
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  await rest();
  pointer(ask()!, "pointerup");
  await rest();
  act(() => ask()!.click());
  expect(draftNow).toBe("> Second answer\n\n");
});

test("phone: scrolling keeps it, letting the selection go takes it away, and the same words don't count", async () => {
  await onPhone();
  await select(words("#b p"), 0, words("#b p"), 13);
  act(() => { document.querySelector("#log")!.dispatchEvent(new Event("scroll")); });
  pointer(document.querySelector("#log")!, "pointerdown");
  pointer(document.querySelector("#log")!, "pointercancel");
  await rest();
  expect(ask()).not.toBeNull();
  expect(document.getSelection()!.toString()).toBe("Second answer");
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event("selectionchange"));
  await rest();
  expect(ask()).toBeNull();
  await select(words("#w p"), 0, words("#w p"), 9);
  expect(ask()).toBeNull(); // still being written
});

test("the quote: every line marked, one empty line at most, table cells apart", () => {
  expect(quoteOf("One\n\n\n\nTwo  \nA\tB\n")).toBe("> One\n>\n> Two\n> A | B");
  expect(addQuote("  \n", "Hi there")).toBe("> Hi there\n\n");
  expect(addQuote("a\n", "Hi there")).toBe("a\n\n> Hi there\n\n");
});

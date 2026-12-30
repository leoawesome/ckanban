import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { act, createElement: h, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useChatFollow } = await import("../../hooks/useChatFollow");
const { useCovered } = await import("./useCovered");

/** 2000px of messages in a chat 800px high, whose bottom `box` px lie behind the floating message box. */
async function floating() {
  const size = { box: 100, messages: 2000 }, seen = { news: 0, stuck: () => false };
  const watching: { el: Element; tell: () => void }[] = [];
  globalThis.ResizeObserver = class {
    constructor(private cb: () => void) {}
    observe(el: Element) { watching.push({ el, tell: this.cb }); }
    disconnect() {}
  } as never;
  const read = (name: string, get: (this: HTMLElement) => number) => Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get });
  read("clientHeight", () => 800);
  read("offsetHeight", function () { return this.className === "clear" ? 800 - size.box : 0; });
  // The log's padding is what the page was told, as in the style sheet.
  read("scrollHeight", function () { return size.messages + (parseFloat(this.parentElement?.style.getPropertyValue("--chatp-under") ?? "") || 0); });
  document.body.innerHTML = "<div></div>";
  const root = createRoot(document.body.firstElementChild!);
  function Chat() {
    const log = useRef<HTMLDivElement>(null), clear = useRef<HTMLDivElement>(null), under = useRef(0);
    const { noteScroll, resized, stickToBottom } = useChatFollow(log, () => seen.news++, undefined, under);
    seen.stuck = () => stickToBottom.current;
    useCovered(clear, under, resized);
    return h("div", {}, h("div", { ref: log, className: "log", onScroll: () => noteScroll(log.current!) }), h("div", { ref: clear, className: "clear" }));
  }
  await act(async () => root.render(h(Chat)));
  const log = document.querySelector<HTMLElement>(".log")!;
  /** From the last message to the box's top edge; 0: it ends right there. */
  const last = () => size.messages - log.scrollTop - (800 - size.box);
  const scroll = (to: number) => act(async () => { log.scrollTop = to; log.dispatchEvent(new Event("scroll")); });
  const grow = (box: number) => act(async () => {
    size.box = box;
    for (const w of watching) if (w.el.className === "clear") w.tell();
    // The browser keeps a log that got shorter inside its new end.
    log.scrollTop = Math.min(log.scrollTop, log.scrollHeight - 800);
  });
  return { log, seen, last, scroll, grow, close: () => act(async () => root.unmount()) };
}

test("at the end of the chat the newest message stays right above the box, however much the box grows or shrinks", async () => {
  const c = await floating();
  await c.scroll(1300);
  expect(c.last()).toBe(0);
  for (const box of [122, 460, 300, 100]) {
    await c.grow(box);
    expect(c.last()).toBe(0);
  }
  // Also right after a press in the chat: the box growing is not something opened there.
  c.log.dispatchEvent(new Event("mousedown"));
  window.dispatchEvent(new Event("mouseup"));
  await c.grow(400);
  expect(c.last()).toBe(0);
  expect(c.seen.stuck()).toBe(true);
  expect(c.seen.news).toBe(0);
  await c.close();
});

test("someone who reads further up isn't moved when the box grows or shrinks, and it is no news", async () => {
  const c = await floating();
  await c.scroll(1300);
  await c.scroll(700);
  for (const box of [122, 460, 100]) {
    await c.grow(box);
    expect(c.log.scrollTop).toBe(700);
  }
  expect(c.seen.stuck()).toBe(false);
  expect(c.seen.news).toBe(0);
  await c.close();
});

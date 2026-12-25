import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { act, createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useShrinkHeader } = await import("./useShrinkHeader");
const { useChatFollow } = await import("./useChatFollow");

test("wrapping a ticket desk keeps history in place and only a reply counts as new", async () => {
  let check!: () => void, notifications = 0, content = 2000, jumpHeight = 0, height = 82;
  globalThis.ResizeObserver = class {
    constructor(cb: () => void) { check = cb; }
    observe() {}
    disconnect() {}
  } as never;
  document.body.innerHTML = '<section class="dk-strip"></section><div class="panel-body"></div>';
  Object.defineProperty(document.querySelector(".dk-strip"), "offsetHeight", { get: () => height });
  const root = createRoot(document.querySelector(".panel-body")!);
  function Log() {
    const ref = useRef<HTMLDivElement>(null);
    const panel = useRef(document.querySelector<HTMLElement>(".panel-body"));
    const slim = useShrinkHeader(panel, true);
    const { noteScroll } = useChatFollow(ref, () => notifications++);
    return createElement("div", { ref, className: "chat-log", "data-slim": slim, onScroll: () => noteScroll(ref.current!) });
  }
  await act(async () => root.render(createElement(Log)));
  const log = document.querySelector<HTMLDivElement>(".chat-log")!;
  Object.defineProperties(log, {
    clientHeight: { get: () => 600 - height - jumpHeight },
    scrollHeight: { get: () => content },
    scrollTop: { value: 800, writable: true },
  });
  log.dispatchEvent(new Event("scroll"));
  log.scrollTop = 500;
  log.dispatchEvent(new Event("scroll"));
  check();
  jumpHeight = 44;
  log.dispatchEvent(new Event("scroll"));
  content += 30;
  check();
  expect(notifications).toBe(1);
  notifications = 0;
  jumpHeight = 52;
  check();
  expect(log.scrollTop).toBe(500);
  expect(notifications).toBe(0);
  log.dispatchEvent(new Event("wheel", { bubbles: true }));
  height = 132;
  check();
  expect(log.scrollTop).toBe(550);
  await act(async () => { log.dispatchEvent(new Event("scroll")); });
  expect(log.dataset.slim).toBe("false");
  expect(notifications).toBe(0);
  height = 82;
  check();
  expect(log.scrollTop).toBe(500);
  log.dispatchEvent(new MouseEvent("mousedown"));
  height = 132;
  check();
  expect(log.scrollTop).toBe(500);
  expect(notifications).toBe(0);
  content += 100;
  check();
  expect(notifications).toBe(1);
  await act(async () => root.unmount());
});

test("a phone's bar that comes and goes above the chat leaves the line he reads in place", async () => {
  let check!: () => void, notifications = 0;
  globalThis.ResizeObserver = class {
    constructor(cb: () => void) { check = cb; }
    observe() {}
    disconnect() {}
  } as never;
  document.body.innerHTML = '<header></header><div class="panel-body"></div>';
  const body = document.querySelector(".panel-body")!;
  const root = createRoot(body);
  function Log() {
    const ref = useRef<HTMLDivElement>(null);
    const { noteScroll } = useChatFollow(ref, () => notifications++);
    return createElement("div", { ref, className: "chat-log", onScroll: () => noteScroll(ref.current!) });
  }
  await act(async () => root.render(createElement(Log)));
  const bar = document.createElement("section");
  bar.className = "dk-strip";
  Object.defineProperty(bar, "offsetHeight", { get: () => 127 });
  const log = document.querySelector<HTMLDivElement>(".chat-log")!;
  Object.defineProperties(log, {
    clientHeight: { get: () => 600 - (bar.isConnected ? 127 : 0) },
    scrollHeight: { get: () => 2000 },
    scrollTop: { value: 1400, writable: true },
  });
  log.dispatchEvent(new Event("scroll"));
  log.scrollTop = 700;
  log.dispatchEvent(new Event("scroll"));
  body.before(bar);
  check();
  expect(log.scrollTop).toBe(827);
  log.dispatchEvent(new Event("scroll"));
  bar.remove();
  check();
  expect(log.scrollTop).toBe(700);
  expect(notifications).toBe(0);
  await act(async () => root.unmount());
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, jest, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 844, height: 390 });
afterAll(() => GlobalRegistrator.unregister());
const { toast, holdHidden } = await import("./toast");
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Toaster } = await import("./toast");
const host = document.body.appendChild(document.createElement("div"));
const root = createRoot(host);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
act(() => root.render(createElement(Toaster)));
/** Messages on screen, without those already fading out (their time ran out). */
const shown = () => Array.from(document.querySelectorAll(".toast:not(.leaving)"), (el) => el.textContent);

// Pass 10: the oldest Undo was hidden while its timer ran, so it could run out without ever being seen.
test("a hidden message's clock stops, and it gets its time back when it shows again", async () => {
  // A clock the test moves itself: on a busy Mac a real 30 ms pause can outlast the message's 60 ms.
  jest.useFakeTimers();
  try {
    const pass = (ms: number) => { jest.advanceTimersByTime(ms); };
    let id = 0;
    act(() => { id = toast("Moved Old ticket to Done", { action: { label: "Undo", run: () => {} }, ms: 60 }); });
    act(() => { holdHidden([id]); pass(120); });
    expect(shown().some((t) => t?.includes("Old ticket"))).toBe(true);
    act(() => { holdHidden([]); pass(30); });
    expect(shown().some((t) => t?.includes("Old ticket"))).toBe(true);
    act(() => pass(300));
    expect(shown().some((t) => t?.includes("Old ticket"))).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});
test("the stack has a place to say how many messages wait hidden", () => {
  expect(document.querySelector(".toaster > .toast-more")).not.toBeNull();
});

test("a message moves out of the way of a message box it would lie on", () => {
  const box = document.body.appendChild(document.createElement("div"));
  box.className = "chat-composer";
  const rect = (el: Element, r: { top: number; bottom: number; left: number; right: number }) => {
    el.getBoundingClientRect = () => ({ ...r, height: r.bottom - r.top, width: r.right - r.left, x: r.left, y: r.top, toJSON() {} });
    el.getClientRects = () => [el.getBoundingClientRect()] as unknown as DOMRectList;
  };
  const stack = document.querySelector<HTMLElement>(".toaster")!;
  let onTop: Element[] = [stack, box];
  document.elementsFromPoint = () => onTop;
  const say = (text: string) => act(() => void toast(text));
  // Bottom centre, as on a computer (this window is 390 high): the box's top edge is at 300.
  rect(stack, { top: 330, bottom: 370, left: 300, right: 540 });
  rect(box, { top: 300, bottom: 380, left: 200, right: 700 });
  say("One");
  expect(parseFloat(stack.style.bottom)).toBeGreaterThanOrEqual(90);
  // A box at the side, and one lower down: nothing moves.
  rect(box, { top: 300, bottom: 380, left: 560, right: 800 });
  say("Two");
  expect(stack.style.bottom).toBe("");
  rect(box, { top: 380, bottom: 390, left: 200, right: 700 });
  say("Three");
  expect(stack.style.bottom).toBe("");
  // One behind an open ticket: only what is in sight counts.
  rect(box, { top: 300, bottom: 380, left: 200, right: 700 });
  onTop = [stack, document.body, box];
  say("Four");
  expect(stack.style.bottom).toBe("");
  box.remove();
});

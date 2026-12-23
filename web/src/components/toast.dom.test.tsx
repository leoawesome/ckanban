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

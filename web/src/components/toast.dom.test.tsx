import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 844, height: 390 });
afterAll(() => GlobalRegistrator.unregister());
const { toast, holdHidden } = await import("./toast");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Toaster } = await import("./toast");
const host = document.body.appendChild(document.createElement("div"));
const root = createRoot(host);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
act(() => root.render(createElement(Toaster)));
const shown = () => Array.from(document.querySelectorAll(".toast"), (el) => el.textContent);

// Pass 10: the oldest Undo was hidden while its timer ran, so it could run out without ever being seen.
test("a hidden message's clock stops, and it gets its time back when it shows again", async () => {
  const id = toast("Moved Old ticket to Done", { action: { label: "Undo", run: () => {} }, ms: 60 });
  await act(async () => { holdHidden([id]); await wait(120); });
  expect(shown().some((t) => t?.includes("Old ticket"))).toBe(true);
  await act(async () => { holdHidden([]); await wait(30); });
  expect(shown().some((t) => t?.includes("Old ticket"))).toBe(true);
  await act(async () => { await wait(300); });
  expect(shown().some((t) => t?.includes("Old ticket"))).toBe(false);
});
test("the stack has a place to say how many messages wait hidden", () => {
  expect(document.querySelector(".toaster > .toast-more")).not.toBeNull();
});

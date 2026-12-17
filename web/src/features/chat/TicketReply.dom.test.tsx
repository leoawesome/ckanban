import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = (async () => new Response("{}")) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { TicketReplyMenu, StepsLine } = await import("./ConvTurn");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterEach(() => act(() => root.render(null)));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

test("message actions open a dialog and simplify only on request", async () => {
  let called = 0;
  const simpler = createElement("button", { onClick: () => called++ }, "Say it simpler");
  await act(async () => root.render(createElement(TicketReplyMenu, { text: () => "reply", simpler })));
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Message actions"]')!;
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  await act(async () => trigger.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[aria-label="Copy this reply"]')).toBeTruthy();
  expect(called).toBe(0);
  await act(async () => Array.from(dialog.querySelectorAll("button")).find(b => b.textContent === "Say it simpler")!.click());
  expect(called).toBe(1);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

test("ticket step history starts closed, reports failures and preserves the quick chat label", () => {
  const props = { items: [{ text: "read" }, { text: "check", error: true as const }], live: false as const, children: "history" };
  act(() => root.render(createElement(StepsLine, { ...props, compact: true })));
  expect(document.querySelector("details")!.hasAttribute("open")).toBe(false);
  expect(document.querySelector(".steps-text")!.textContent).toBe("2 steps");
  expect(document.querySelector("summary")!.textContent).toContain("1 failed");
  act(() => root.render(createElement(StepsLine, props)));
  expect(document.querySelector(".steps-text")!.textContent).toBe("Did 2 steps");
});

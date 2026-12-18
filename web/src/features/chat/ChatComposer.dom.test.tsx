import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async () => Response.json({ available: true }),
});
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ChatComposer } = await import("./ChatComposer");
const { useImagePaste } = await import("../../lib/imagePaste");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

test("the shared box switches from stop to send and only shows tools supplied by its chat", async () => {
  const actions: string[] = [];
  function Box({ ticket }: { ticket: boolean }) {
    const setDraft = () => {};
    return createElement(ChatComposer, {
      images: useImagePaste(setDraft), target: useRef<HTMLTextAreaElement>(null), phone: false,
      field: { "aria-label": "Message" }, draft: ticket ? "Change course" : "", setDraft,
      running: true, stopping: false, onStop: () => actions.push("stop"), onSend: () => actions.push("send"),
      hint: null, context: null, extra: ticket ? [{ label: "Mention", onSelect: () => actions.push("mention") }] : undefined,
    });
  }
  const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
  await act(async () => root.render(createElement(Box, { ticket: false })));
  expect(document.querySelector("textarea")?.getAttribute("rows")).toBe("1");
  await click(".go-btn.stop");
  await click(".more-btn");
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("Screenshot");
  expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Mention");
  await click(".more-btn");
  await act(async () => root.render(createElement(Box, { ticket: true })));
  await click(".go-btn.send");
  await click(".more-btn");
  await click('[role="menuitem"]:last-child');
  expect(actions).toEqual(["stop", "send", "mention"]);
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 390, height: 844 });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} }, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
globalThis.fetch = (async () => new Promise(() => {})) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FloatingChats, FACES_BACK_MS } = await import("./FloatingChats");

test("phone faces step aside while anything scrolls and come back once it stops", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const list = document.body.appendChild(document.createElement("div"));
  const props = {
    profile: { slug: "west", name: "West", path: "/west" } as any, phone: true, rightCover: 0, ticketId: null, open: null,
    ais: [{ id: "teammate:sam", name: "Sam", kind: "claude", floating: true }] as any, fresh: new Set<string>(), chooser: false, switchRequest: 0,
    onOpen() {}, onChooser() {}, onSave() {}, onOpenTicket() {},
  };
  const stack = () => document.querySelector(".ai-stack")!;
  try {
    await act(async () => root.render(createElement(FloatingChats, props)));
    expect(stack().classList.contains("scrolling")).toBe(false);
    await act(async () => { list.dispatchEvent(new Event("scroll")); });
    expect(stack().classList.contains("scrolling")).toBe(true);
    await act(async () => { await Bun.sleep(FACES_BACK_MS / 2); list.dispatchEvent(new Event("scroll")); await Bun.sleep(FACES_BACK_MS / 2 + 20); });
    expect(stack().classList.contains("scrolling")).toBe(true);
    await act(async () => { await Bun.sleep(FACES_BACK_MS); });
    expect(stack().classList.contains("scrolling")).toBe(false);
    // Computers keep the faces where they are.
    await act(async () => root.render(createElement(FloatingChats, { ...props, phone: false })));
    await act(async () => { list.dispatchEvent(new Event("scroll")); });
    expect(stack().classList.contains("scrolling")).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

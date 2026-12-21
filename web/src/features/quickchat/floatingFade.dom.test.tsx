import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/", width: 390, height: 844 });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} }, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
globalThis.fetch = (async () => new Promise(() => {})) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { FloatingChats } = await import("./FloatingChats");

test("floating faces stay in place and open immediately during scrolling", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const list = document.body.appendChild(document.createElement("div"));
  const onOpen = mock((_id: string | null) => {});
  const props = {
    profile: { slug: "west", name: "West", path: "/west" } as any, phone: true, rightCover: 0, ticketId: null, open: null,
    ais: [{ id: "teammate:sam", name: "Sam", kind: "claude", floating: true }] as any, fresh: new Set<string>(), thinking: new Set<string>(), chooser: false, switchRequest: 0,
    onOpen, onChooser() {}, onSave() {}, onOpenTicket() {},
  };
  const stack = () => document.querySelector(".ai-stack")!;
  try {
    for (const phone of [true, false]) {
      await act(async () => root.render(createElement(FloatingChats, { ...props, phone })));
      const face = stack().querySelector<HTMLButtonElement>(".ai-fab")!;
      for (const target of [list, document, list]) {
        await act(async () => { target.dispatchEvent(new Event("scroll")); });
        expect(stack().classList.contains("scrolling")).toBe(false);
        expect(stack().querySelector(".ai-fab")).toBe(face);
      }
      await act(async () => face.click());
      expect(onOpen).toHaveBeenCalledWith("teammate:sam");
      onOpen.mockClear();
    }
  } finally {
    await act(async () => root.unmount());
  }
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/sample" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuickChatPane } = await import("./QuickChat");

// The chats list arrives after the user may have started typing in New (a slow phone connection).
test.each([[true, true], [true, false], [false, true], [false, false]])("late chat history, typed %p, phone %p", async (typed, phone) => {
  localStorage.clear();
  const at = new Date().toISOString();
  let release!: () => void;
  const late = new Promise<void>(resolve => { release = resolve; });
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, options: RequestInit = {}) => {
    if (url.split("?")[0]!.endsWith("/chats") && options.method !== "POST") {
      await late;
      return Response.json({ chats: [{ id: "Bravo", title: "Bravo", face: "teammate:pip", updatedAt: at, createdAt: at }], next: null });
    }
    return Response.json({ entries: [], start: 0 });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const wait = async (ready: () => unknown) => {
    for (let i = 0; i < 80 && !ready(); i++) await Bun.sleep(5);
    expect(!!ready()).toBe(true);
  };
  const box = () => host.querySelector<HTMLTextAreaElement>(".composer textarea")!;
  const title = () => host.querySelector(".qc-title")?.textContent;
  try {
    root.render(createElement(QuickChatPane, {
      profile: { slug: "sample" } as Profile, phone, ai: "teammate:pip", ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude" } as any],
      onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
    }));
    await wait(() => box());
    expect(title()).toBe("New chat");
    if (typed) {
      box().focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "Check parcel 505");
      box().dispatchEvent(new Event("input", { bubbles: true }));
      await wait(() => box().value === "Check parcel 505");
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try { await act(async () => { release(); await Bun.sleep(20); }); }
    finally { Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); }
    if (typed) {
      await Bun.sleep(30);
      expect(title()).toBe("New chat");
      expect(box().value).toBe("Check parcel 505");
      expect(localStorage.getItem("ckanban.chat.sample|teammate:pip")).toBe("");
    } else {
      await wait(() => title() === "Bravo");
      expect(box().value).toBe("");
    }
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
});

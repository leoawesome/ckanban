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

test.each(["Bravo", "new draft", "normal"])("first send resolves after %s", async mode => {
  const key = "ckanban.chat.sample";
  localStorage.clear();
  const at = new Date().toISOString();
  const chat = (id: string) => ({ id, title: id, face: "claude", updatedAt: at, createdAt: at });
  let finish!: () => void;
  let sends = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, options: RequestInit = {}) => {
    if (url.split("?")[0]!.endsWith("/chats")) {
      if (options.method !== "POST") return Response.json({ chats: [chat("Bravo")], next: null });
      sends++;
      await new Promise<void>(resolve => { finish = resolve; });
      return { ok: true, json: async () => chat("Created") };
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
  const type = (value: string) => {
    box().focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  };
  try {
    root.render(createElement(QuickChatPane, {
      profile: { slug: "sample" } as Profile, phone: true, ai: "claude", ais: null,
      onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
    }));
    // Wait for the initial chat list and its default pick before starting a send.
    await wait(() => host.querySelector(".qc-title")?.textContent === "Bravo");
    host.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!.click();
    await wait(() => host.querySelector(".qc-title")?.textContent === "New chat");
    type("First");
    await wait(() => host.querySelector(".composer button[aria-label='Send']:not([disabled])"));
    const send = host.querySelector<HTMLButtonElement>(".composer button[aria-label='Send']")!;
    send.click();
    if (mode === "normal") send.click();
    await wait(() => finish && !box().value);
    if (mode === "Bravo") {
      host.querySelector<HTMLButtonElement>(".qc-nav")!.click();
      await wait(() => document.querySelector(".qc-row"));
      document.querySelector<HTMLButtonElement>(".qc-row")!.click();
      await wait(() => host.querySelector(".qc-title")?.textContent === "Bravo");
    }
    const draft = mode === "normal" ? "" : "Only here\n![image](/api/attachments/photo.png)";
    if (draft) type(draft);
    if (draft) await wait(() => box().value === draft);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try { await act(async () => { finish(); }); }
    finally { Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); }
    if (mode === "normal") await wait(() => localStorage.getItem(key) === "Created");
    expect(localStorage.getItem(key)).toBe(mode === "normal" ? "Created" : mode === "Bravo" ? "Bravo" : "");
    expect(box().value).toBe(draft);
    if (draft) expect(document.activeElement === box()).toBe(true);
    expect(sends).toBe(1);
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
});

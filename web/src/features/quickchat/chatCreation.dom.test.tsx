import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { until as wait } from "../../lib/pageWait";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/sample" });
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuickChatPane } = await import("./QuickChat");

test.each(["Bravo", "new draft", "normal", "new empty", "new edited", "existing empty", "existing edited", "existing switched", "existing stale", "existing missing"])("quick chat send with %s", async mode => {
  const existing = mode.startsWith("existing");
  const timeout = existing || mode === "new empty" || mode === "new edited";
  const key = "ckanban.chat.sample|teammate:pip";
  localStorage.clear();
  const at = new Date().toISOString();
  let face = "teammate:pip";
  const chat = (id: string) => ({ id, title: id, face, updatedAt: at, createdAt: at });
  let finish!: () => void;
  let sends = 0;
  const urls: string[] = [];
  const bodies: unknown[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, options: RequestInit = {}) => {
    if (options.method === "PATCH") {
      bodies.push(JSON.parse(String(options.body)));
      return Response.json({ error: "This chat changed teammates." }, { status: 409 });
    }
    if (url.split("?")[0]!.endsWith("/chats") || url.endsWith("/messages")) {
      if (options.method !== "POST") return Response.json({ chats: [chat("Bravo")], next: null });
      sends++;
      urls.push(url);
      bodies.push(JSON.parse(String(options.body)));
      if (timeout && sends === 2) return Response.json(chat("Created"));
      await new Promise<void>(resolve => { finish = resolve; });
      if (mode === "existing stale" || mode === "existing switched") return Response.json({ error: "This chat changed teammates." }, { status: 409 });
      if (mode === "existing missing") return Response.json({ code: "owner-missing", error: "Choose a teammate" }, { status: 409 });
      if (timeout) return Response.json({ error: "offline" }, { status: 504 });
      return { ok: true, json: async () => chat("Created") };
    }
    return Response.json({ entries: [], start: 0 });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const box = () => host.querySelector<HTMLTextAreaElement>(".composer textarea")!;
  const type = (value: string) => {
    box().focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  };
  try {
    root.render(createElement(QuickChatPane, {
      profile: { slug: "sample" } as Profile, phone: true, ai: "teammate:pip", ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude" } as any],
      onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
    }));
    // Wait for the initial chat list and its default pick before starting a send.
    await wait(() => host.querySelector(".qc-title")?.textContent === "Bravo");
    if (!existing) {
      host.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!.click();
      await wait(() => host.querySelector(".qc-title")?.textContent === "New chat");
    }
    const first = "First ![image](/api/attachments/first.png)";
    type(first);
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
    const draft = mode === "normal" || mode.endsWith("empty") || mode === "existing stale" || mode === "existing missing" ? "" : "Only here\n![image](/api/attachments/photo.png)";
    if (draft) type(draft);
    if (draft) await wait(() => box().value === draft);
    if (mode === "existing switched") {
      root.render(null);
      await wait(() => !box());
    }
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    try { await act(async () => { finish(); }); }
    finally { Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT"); }
    if (mode === "existing switched") {
      face = "teammate:blue";
      root.render(createElement(QuickChatPane, {
        profile: { slug: "sample" } as Profile, phone: true, ai: face,
        ais: [{ id: face, name: "Blue", teammate: "blue", kind: "claude" } as any],
        onSwitchAi() {}, onChoose() {}, onOpenTicket() {},
      }));
      await wait(() => box()?.value === draft && host.querySelector(".send-recovery"));
      host.querySelector<HTMLButtonElement>('[aria-label="Retry failed message"]')!.click();
      await Promise.resolve();
      expect(sends).toBe(1);
      await wait(() => document.body.textContent?.includes("Send to Blue"));
      Array.from(document.querySelectorAll("button")).find(b => b.textContent?.startsWith("Cancel"))!.click();
      await wait(() => !document.body.textContent?.includes("Send to Blue"));
      type(draft + " edited");
      host.querySelector<HTMLButtonElement>(".composer button[aria-label='Send']")!.click();
      await wait(() => document.body.textContent?.includes("Send to Blue"));
      expect(sends).toBe(1);
      Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Send to Blue")!.click();
      await wait(() => sends === 2);
      expect(bodies[1]).toMatchObject({ text: draft + " edited", expectedFace: face });
      expect(host.querySelector(".send-recovery")?.textContent).toContain(first);
      host.querySelector<HTMLButtonElement>(".send-recovery button:last-child")!.click();
      await wait(() => !host.querySelector(".send-recovery"));
      return;
    }
    if (mode === "existing stale") {
      expect(box().value).toBe(first);
      expect(sends).toBe(1);
      return;
    }
    if (mode === "existing missing") {
      expect(host.textContent).toContain("Continue with Pip");
      expect(box()).toBeNull();
      Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Continue with Pip")!.click();
      await wait(() => bodies.length === 2);
      expect(bodies[1]).toEqual({ ai: "teammate:pip", expectedFace: "teammate:pip" });
      expect(sends).toBe(1);
      return;
    }
    if (mode === "normal") await wait(() => localStorage.getItem(key) === "Created");
    if (!existing) expect(localStorage.getItem(key)).toBe(mode === "normal" ? "Created" : mode === "Bravo" ? "Bravo" : "");
    expect(box().value).toBe(draft);
    if (draft) expect(document.activeElement === box()).toBe(true);
    if (timeout) {
      expect(sends).toBe(1);
      expect(host.querySelector(".send-recovery")?.textContent).toContain(existing ? "Retry is safe" : "Delivery unknown");
      // Kept for a reload with its id; a new chat's first message has none the board would know.
      expect(Object.keys(localStorage).filter(k => k.startsWith("ckanban.sending."))).toHaveLength(existing ? 1 : 0);
      const retry = host.querySelector<HTMLButtonElement>('[aria-label="Retry failed message"]')!;
      retry.click();
      retry.click();
      await wait(() => !host.contains(retry));
      expect(box().value).toBe(draft);
      if (!existing) expect(localStorage.getItem(key)).toBe(draft ? "" : "Created");
      expect(urls).toEqual(Array(2).fill("/api/profiles/sample/chats" + (existing ? "/Bravo/messages" : "")));
      expect(bodies).toEqual(Array(2).fill({ text: first, ...(existing ? { expectedFace: "teammate:pip" } : { ai: "teammate:pip" }), typed: true, restartEligible: true, requestId: expect.any(String) }));
      expect((bodies[0] as any).requestId === (bodies[1] as any).requestId).toBe(existing);
    } else expect(sends).toBe(1);
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
});

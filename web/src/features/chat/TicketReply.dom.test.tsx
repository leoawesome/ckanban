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

Object.assign(globalThis, { EventSource: class extends EventTarget { close() {} } });
const { Chat } = await import("./Chat");
const { draftKey, save } = await import("../../lib/drafts");

for (const multiSelect of [false, true]) {
  test(`${multiSelect ? "Send answer" : "Auto-send"} leaves a separate draft intact through failure and retry`, async () => {
    const id = multiSelect ? "manual" : "auto";
    const ticket = { id, title: "Test", status: "review", sessionId: id } as import("../../lib/api").Ticket;
    const draft = "Later\n[check.txt](/api/attachments/check.txt)";
    save(localStorage, draftKey("board", id), draft);
    const sent: string[] = [];
    const errors: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/chat")) {
        sent.push(JSON.parse(String(init?.body)).text);
        if (sent.length === 1) return Response.json({ error: "offline" }, { status: 500 });
      }
      if (String(url).includes("/files") || String(url).includes("/outputs")) return Response.json([]);
      return Response.json({ runs: [], files: [], options: [], start: 0, entries: [{
        role: "assistant", kind: "text", uuid: id, text: "Pick", at: new Date().toISOString(),
        questions: [{ question: "Size?", options: [{ label: "Small" }, { label: "Large" }], multiSelect }],
      }] });
    }) as typeof fetch;
    try {
      const show = () => root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket],
        onOpenTicket: () => {}, onError: (message) => errors.push(message) }));
      const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
      const box = () => document.querySelector<HTMLTextAreaElement>(".composer textarea")!.value;
      await act(async () => show());
      await click(".qopt");
      if (multiSelect) await click(".qmain");
      expect(errors).toContain("offline");
      expect(box()).toBe(draft);
      await click(".qmain");
      expect(sent).toEqual(["My answers:\n- Size? → Small", "My answers:\n- Size? → Small"]);
      expect(box()).toBe(draft);
      act(() => root.render(null));
      await act(async () => show());
      expect(box()).toBe(draft);
      await click('.composer [aria-label="Send"]');
      expect(sent.at(-1)).toBe(draft);
      expect(box()).toBe("");
    } finally {
      globalThis.fetch = original;
    }
  }, 30000);
}

for (const [origin, choice] of [
  ["legacy", "normal"], ["legacy", "Send anyway"], ["held", "normal"], ["held", "Send anyway"], ["held", "Send in a fresh chat"],
]) {
  test(origin + " drafts cannot restart through reload and retry with " + choice, async () => {
    const id = origin + "-" + choice;
    const cache = { tokens: 60000, at: "2025-01-01T00:00:00Z", ttl: "1h" };
    const ticket = { id, title: "Test", status: "review", sessionId: id,
      session: choice === "normal" ? undefined : { cache } } as unknown as import("../../lib/api").Ticket;
    const original = globalThis.fetch;
    const sent: any[] = [];
    const text = origin === "legacy" && choice === "Send anyway" ? "ask @codex" : "Force restart";
    globalThis.fetch = (async (url, init) => {
      if (String(url).endsWith("/chat")) {
        sent.push(JSON.parse(String(init?.body)));
        if (sent.length === 1) return Response.json({ error: "offline" }, { status: 500 });
      }
      if (String(url).includes("/files") || String(url).includes("/outputs")) return Response.json([]);
      return Response.json({ runs: [], files: [], options: [], start: 0, entries: [{
        role: "assistant", kind: "text", uuid: id, text: "Pick", at: new Date().toISOString(), replies: [text],
      }] });
    }) as typeof fetch;
    try {
      const show = () => root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket],
        onOpenTicket: () => {}, onError: () => {} }));
      const box = () => document.querySelector<HTMLTextAreaElement>(".composer textarea")!;
      const send = () => act(async () => document.querySelector<HTMLButtonElement>('.composer [aria-label="Send"]')!.click());
      const type = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), value);
        box().dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (origin === "legacy") save(localStorage, draftKey("board", id), text);
      await act(async () => show());
      if (origin === "held") await act(async () => {
        document.querySelector(".quick-reply")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
        await Bun.sleep(550);
      });
      expect(box().value).toBe(text);
      act(() => root.render(null));
      await act(async () => show());
      await send();
      if (choice !== "normal") await act(async () => Array.from(document.querySelectorAll("button")).find(b => b.textContent === choice)!.click());
      expect(sent[0]).toMatchObject({ text, typed: origin === "legacy", restartEligible: false, ...(choice === "normal" ? {} : choice === "Send anyway" ? { keep: true } : { fresh: true }) });
      await send();
      expect(sent[1]).toMatchObject({ text, typed: origin === "legacy", restartEligible: false });
      await type(text);
      act(() => root.render(null));
      await act(async () => show());
      expect(box().value).toBe(text);
      await send();
      expect(sent[2]).toMatchObject({ text, typed: true, restartEligible: true });
      if (origin === "legacy") {
        act(() => root.render(null));
        save(localStorage, draftKey("board", id), text);
        await act(async () => show());
        await type("");
        expect(localStorage.getItem(draftKey("board", id))).toBeNull();
        await type(text);
        await send();
        expect(sent[3]).toMatchObject({ text, typed: true, restartEligible: true });
      }
    } finally {
      globalThis.fetch = original;
    }
  });
}

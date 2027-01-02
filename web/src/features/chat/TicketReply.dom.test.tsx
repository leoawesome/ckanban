import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = (async () => new Response("{}")) as unknown as typeof fetch;
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ReplyActions } = await import("./ConvTurn");
const root = createRoot(document.body.appendChild(document.createElement("div")));
afterEach(() => act(() => root.render(null)));
afterAll(() => {
  act(() => root.unmount());
  return GlobalRegistrator.unregister();
});

test("inline reply actions simplify only on request", async () => {
  let called = 0;
  const simpler = createElement("button", { onClick: () => called++ }, "Say it simpler");
  await act(async () => root.render(createElement(ReplyActions, { text: () => "reply", simpler })));
  const actions = document.querySelector(".reply-actions")!;
  expect(actions.querySelector('[aria-label="Copy this reply"]')).toBeTruthy();
  expect(called).toBe(0);
  await act(async () => Array.from(actions.querySelectorAll("button")).find(b => b.textContent === "Say it simpler")!.click());
  expect(called).toBe(1);
});

let events: { onmessage?: (m: { data: string }) => void };
Object.assign(globalThis, { EventSource: class extends EventTarget {
  onmessage?: (m: { data: string }) => void;
  constructor() { super(); events = this; }
  close() {}
} });
const { Chat } = await import("./Chat");
const { draftKey, save } = await import("../../lib/drafts");

test("ticket replies share Ask AI actions and expandable step failures", async () => {
  const ticket = { id: "steps", title: "Test", status: "review", sessionId: "steps" } as import("../../lib/api").Ticket;
  const original = globalThis.fetch;
  const at = new Date().toISOString();
  globalThis.fetch = (async (url) => {
    if (String(url).includes("/files") || String(url).includes("/outputs")) return Response.json([]);
    return Response.json({ runs: [], files: [], options: [], start: 0, entries: [
      { role: "assistant", kind: "text", uuid: "reply", text: "Here is the update. ".repeat(7), at },
      { role: "assistant", kind: "tool", uuid: "read", text: "Read", at },
      { role: "assistant", kind: "tool", uuid: "check", text: "Check", error: true, at },
    ] });
  }) as typeof fetch;
  try {
    await act(async () => root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket],
      onOpenTicket: () => {}, onError: () => {} })));
    const actions = document.querySelector(".reply-text + .reply-actions.newest.last-of-turn");
    expect(actions?.textContent).toContain("Copy");
    expect(actions?.textContent).toContain("Say it simpler");
    const steps = document.querySelector<HTMLDetailsElement>("details.steps-line")!;
    expect(steps.hasAttribute("open")).toBe(false);
    expect(steps.querySelector(".steps-text")!.textContent).toBe("Did 2 steps");
    expect(steps.querySelector("summary")!.textContent).toContain("1 failed");
    expect(steps.querySelector(".tool-rows")).toBeTruthy();
  } finally {
    globalThis.fetch = original;
  }
});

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
        return Response.json({ id });
      }
      if (String(url).includes("/files") || String(url).includes("/outputs")) return Response.json([]);
      return Response.json({ runs: [], files: [], options: [], start: 0, entries: [{
        role: "assistant", kind: "text", uuid: id, text: "Pick", at: new Date().toISOString(),
        questions: [{ question: "Size?", options: [{ label: "Small" }, { label: "Large" }], multiSelect }],
      }] });
    }) as typeof fetch;
    try {
      const counts: (number | null)[] = [];
      const show = () => root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket],
        onFormCount: count => counts.push(count),
        onOpenTicket: () => {}, onError: (message) => errors.push(message) }));
      const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());
      const box = () => document.querySelector<HTMLTextAreaElement>(".composer textarea")!.value;
      await act(async () => show());
      expect(counts.at(-1)).toBe(1);
      await click(".qopt");
      if (multiSelect) await click(".qmain");
      expect(errors).toContain("offline");
      expect(counts.at(-1)).toBe(1);
      expect(box()).toBe(draft);
      await click(".qmain");
      expect(counts.at(-1)).toBeNull();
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
        return Response.json({ id });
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
      expect(box().value).toBe("");
      expect(document.querySelector(".send-recovery")?.textContent).toContain("Retry is safe");
      expect(document.querySelector('.composer [aria-label="Send"]')).toBeNull();
      await act(async () => document.querySelector<HTMLButtonElement>('.composer [aria-label="Speak your message"]')!.click());
      expect(document.querySelector(".speech-bar, .speech-card")).toBeNull();
      expect(sent).toHaveLength(1);
      await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Retry failed message"]')!.click());
      expect(sent[1]).toEqual({ ...sent[0], requestId: expect.any(String) });
      await type(text);
      act(() => root.render(null));
      await act(async () => show());
      expect(box().value).toBe(text);
      await send();
      if (choice === "Send in a fresh chat") {
        expect(sent).toHaveLength(2);
        await act(async () => Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Send anyway")!.click());
        expect(sent[2].keep).toBe(true);
      }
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

test("a reply still marks the jump button when the log rewraps at the same time", async () => {
  const original = globalThis.fetch;
  const entries = [{ role: "assistant", kind: "text", uuid: "first", text: "First", at: new Date().toISOString() }];
  globalThis.fetch = (async (url) => !String(url).match(/\/files|\/outputs/)
    ? Response.json({ runs: [], files: [], options: [], start: 0, entries }) : Response.json([])) as typeof fetch;
  const render = (sessionId: string) => {
    const ticket = { id: "jump", title: "Chat", status: "review", sessionId } as import("../../lib/api").Ticket;
    root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket], onOpenTicket: () => {}, onError: () => {} }));
  };
  try {
    await act(async () => render("first"));
    const log = document.querySelector<HTMLElement>(".chat-log")!;
    let width = 390;
    Object.defineProperties(log, {
      clientWidth: { get: () => width },
      clientHeight: { value: 500 },
      scrollHeight: { get: () => width === 390 ? 2000 : 1500 },
      scrollTop: { value: 1500, writable: true },
    });
    await act(async () => log.dispatchEvent(new Event("scroll")));
    log.scrollTop = 180;
    await act(async () => log.dispatchEvent(new Event("scroll")));
    expect(log.nextElementSibling?.querySelector("button")?.className).toBe("jump-latest");
    width = 600;
    entries.push({ ...entries[0]!, uuid: "second", text: "Second" });
    await act(async () => render("second"));
    expect(log.textContent).toContain("Second");
    expect(log.nextElementSibling?.querySelector("button")?.className).toBe("jump-latest fresh");
    expect(log.scrollTop).toBe(180);
  } finally {
    globalThis.fetch = original;
  }
});

for (const streaming of [true, false]) {
  test(`ticket steps stay where they happened ${streaming ? "while streaming and saving" : "after reload with multiple groups"}`, async () => {
    const id = streaming ? "stream" : "reload";
    const ticket = { id, title: "Test", status: "in_progress", sessionId: id, running: streaming } as import("../../lib/api").Ticket;
    const original = globalThis.fetch;
    const at = new Date().toISOString();
    const first = "I’ll check which tools change";
    const next = "I checked what changes";
    const entries = [first, "Read", "Check", "Read", "Check", next, "Edit", "Done"].map((text, i) => ({
      role: "assistant", kind: [0, 5, 7].includes(i) ? "text" : "tool", uuid: id + i, text, at,
    }));
    let count = streaming ? 5 : entries.length;
    globalThis.fetch = (async (url) => {
      if (String(url).includes("/files") || String(url).includes("/outputs")) return Response.json([]);
      return Response.json({ runs: [], files: [], options: [], start: 0, entries: entries.slice(0, count) });
    }) as typeof fetch;
    const rows = () => Array.from(document.querySelectorAll(".reply-text, .steps-text"), el => el.textContent?.trim());
    const draft = (text: string, final?: string) => act(async () => {
      events.onmessage!({ data: JSON.stringify({ type: "draft", profile: "board", id, text, final }) });
    });
    try {
      await act(async () => root.render(createElement(Chat, { slug: "board", ticket, tickets: [ticket],
        onOpenTicket: () => {}, onError: () => {} })));
      if (streaming) {
        expect(document.querySelectorAll(".steps-line.live")).toHaveLength(1);
        await draft(next);
        expect(rows()).toEqual([first, next, "Did 4 steps"]);
        await draft("", next);
        expect(rows()).toEqual([first, next, "Did 4 steps"]);
        count = 6;
        await draft("");
        // Saved: the steps sit between the replies they came between.
        expect(rows()).toEqual([first, "Did 4 steps", next]);
      } else {
        expect(rows()).toEqual([first, "Did 4 steps", next, "Did 1 step", "Done"]);
      }
      expect(document.querySelector(".steps-line.live")).toBeNull();
    } finally {
      globalThis.fetch = original;
    }
  });
}

test("a planning chat: Start work waits while ready answers show, and the box names the teammate once it has replied", async () => {
  const original = globalThis.fetch;
  const chat = async (id: string, entries: object[], start = true) => {
    const ticket = { id, title: "Test", status: "planning", sessionId: id } as import("../../lib/api").Ticket;
    globalThis.fetch = (async (url) => {
      if (String(url).includes("/files") || String(url).includes("/outputs")) return Response.json([]);
      return Response.json({ runs: [], files: [], options: [], start: 0, entries });
    }) as typeof fetch;
    await act(async () => root.render(createElement(Chat, { key: id, slug: "board", ticket, tickets: [ticket], onOpenTicket: () => {}, onError: () => {},
      turnBar: { start, forForm: false, render: () => createElement("p", { className: "bar" }, "Next step") } })));
    return { bar: !!document.querySelector(".bar"), box: document.querySelector("textarea")!.placeholder };
  };
  const at = new Date().toISOString();
  const user = { role: "user", kind: "text", uuid: "u", text: "Plan it", at };
  const reply = { role: "assistant", kind: "text", uuid: "a", text: "Paper first?", at };
  try {
    expect(await chat("new", [])).toEqual({ bar: true, box: "Describe your idea…" });
    expect((await chat("asked", [user])).box).toBe("Describe your idea…");
    const replied = await chat("replied", [user, reply]);
    expect(replied.bar).toBe(true);
    expect(replied.box).toStartWith("Message ");
    expect((await chat("ready", [user, { ...reply, replies: ["Paper"] }])).bar).toBe(false);
    // Another goal's bar (a sign-in, a form) stays.
    expect((await chat("goal", [user, { ...reply, replies: ["Paper"] }], false)).bar).toBe(true);
  } finally {
    globalThis.fetch = original;
  }
});

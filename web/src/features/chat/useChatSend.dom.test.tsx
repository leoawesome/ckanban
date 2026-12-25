// What Chat's Send tells the server (happy-dom): words the user typed may call a visitor by @, a tapped reply may not.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const sent: any[] = [];
globalThis.fetch = (async (_url: string, init?: RequestInit) => {
  sent.push(JSON.parse(String(init?.body)));
  return new Response('{"id":"t1"}', { headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useChatSend, editDraft } = await import("./useChatSend");

test("each send identifies typed words and carries a distinct request ID", async () => {
  let chat!: ReturnType<typeof useChatSend>;
  const nothing = () => {};
  function Host() {
    chat = useChatSend({
      commands: null, draft: { typed: "ask @codex" }, images: { uploading: false, clearError: nothing } as any, onError: nothing, running: false, setDraft: nothing,
      setPending: nothing, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: "t1" } as any,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Host)));
  await act(async () => { await chat.send("ask @codex", { draft: true }); });
  await act(async () => { await chat.send("Ask @gemini", { draft: false }); });
  act(() => root.unmount());
  expect(sent).toMatchObject([{ text: "ask @codex" }, { text: "Ask @gemini", typed: false }]);
  expect(sent[0].typed).toBe(true);
  expect(sent[1].own).toBeUndefined();
  expect(sent.map(r => r.restartEligible)).toEqual([false, false]);
  expect(sent[0].requestId).toMatch(/^[a-f0-9-]{36}$/);
  expect(sent[1].requestId).not.toBe(sent[0].requestId);
});

test("a button's words are never typed, and a changed ready reply is the user's", async () => {
  let chat!: ReturnType<typeof useChatSend>;
  const nothing = () => {};
  const send = async (draft: Parameters<typeof editDraft>[0], text: string, how?: { draft: boolean }) => {
    function Host() {
      chat = useChatSend({
        commands: null, draft, images: { uploading: false, clearError: nothing } as any, onError: nothing, running: false, setDraft: nothing,
        setPending: nothing, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: "t1" } as any,
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(createElement(Host)));
    await act(async () => { await chat.send(text, how); });
    act(() => root.unmount());
    const { typed, own } = sent.at(-1);
    return { typed, own };
  };
  // Try again under a failed run, while something typed stands in the box.
  expect(await send({ typed: "half a thought" }, "Please try again")).toEqual({ typed: false, own: undefined });
  expect(await send({ suggestion: "Ship it" }, "Ship it", { draft: true })).toEqual({ typed: false, own: undefined });
  expect(await send(editDraft({ suggestion: "Ship it" }, "Ship it today"), "Ship it today", { draft: true })).toEqual({ typed: false, own: "Ship it today" });
});

test("a message the board took is marked sent, so it leaves Sending… once the run has it", async () => {
  const { useState } = await import("react");
  let chat!: ReturnType<typeof useChatSend>;
  let pending: { text: string; steer: boolean; sent?: boolean }[] = [];
  const nothing = () => {};
  function Host() {
    const [ps, setPending] = useState<typeof pending>([]);
    pending = ps;
    chat = useChatSend({
      commands: null, draft: "", images: { clearError: nothing } as any, onError: nothing, running: true, setDraft: nothing,
      setPending, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: "t1" } as any,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Host)));
  await act(async () => { await chat.send("keep going", { draft: false }); });
  expect(pending).toEqual([{ text: "keep going", steer: true, sent: true }]);
  act(() => root.unmount());
});

test("/model and /effort go out while the ticket works", async () => {
  let chat!: ReturnType<typeof useChatSend>;
  const nothing = () => {}, errors: string[] = [], start = sent.length;
  function Host() {
    chat = useChatSend({
      commands: null, draft: "", images: { clearError: nothing } as any, onError: (m: string) => errors.push(m), running: true, setDraft: nothing,
      setPending: nothing, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false,
      ticket: { id: "t1", running: true, status: "in_progress" } as any,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Host)));
  await act(async () => { await chat.send("/effort low"); await chat.send("/model sonnet"); });
  act(() => root.unmount());
  expect([errors, sent.slice(start).map(r => r.text)]).toEqual([[], ["/effort low", "/model sonnet"]]);
});

test("programmatic chat calls default to no restart permission", async () => {
  const { api } = await import("../../lib/api");
  const start = sent.length;
  await api.chat("b", "t1", "Force restart");
  await api.newChat("b", "Force restart");
  await api.chatSend("b", "c1", "Force restart");
  expect(sent.slice(start).map(r => r.restartEligible)).toEqual([false, false, false]);
});

test.each([409, 408, 503, 504].flatMap(status => [false, true].map(edited => ({ status, edited }))))(
  "expired chat keeps fresh choice after %p", async ({ status, edited }) => {
  const { useState } = await import("react");
  const first = "First ![image](/api/attachments/first.png)";
  const second = edited ? "Second ![image](/api/attachments/second.png)" : "";
  const at = new Date(0).toISOString();
  const slug = "sample-" + status + edited;
  let chat!: ReturnType<typeof useChatSend>;
  let edit!: (text: string) => void;
  let value = "";
  const nothing = () => {};
  function Host() {
    const [draft, set] = useState({ typed: first });
    value = draft.typed;
    edit = text => set({ typed: text });
    chat = useChatSend({
      commands: null, draft, images: { clearError: nothing } as any, onError: nothing, running: false,
      setDraft: v => set({ typed: typeof v === "string" ? v : "typed" in v ? v.typed : v.suggestion }),
      setPending: nothing, setUndo: nothing, setUndone: nothing, slug, stickToBottom: { current: true },
      stopping: false, ticket: { id: "t_sample", session: { cache: { at, ttl: "1h", tokens: 100000 } } } as any,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const original = globalThis.fetch;
  let finish!: (r: Response) => void;
  const calls: unknown[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push([url, JSON.parse(String(init.body))]);
    return new Promise<Response>(resolve => { finish = resolve; });
  }) as unknown as typeof fetch;
  try {
    act(() => root.render(createElement(Host)));
    act(() => chat.submit());
    expect(chat.asking).toBe(true);
    act(() => { chat.sendFresh(); });
    expect(calls.length).toBe(1);
    if (edited) act(() => edit(second));
    for (let i = 0; i < 2; i++) {
      await act(async () => finish(Response.json({ error: "refused" }, { status: i ? 409 : status })));
      expect(calls.length).toBe(i + 1);
      if (status !== 409) expect(chat.failure?.reason).toContain("Retry is safe");
      expect(chat.failure?.mode.fresh).toBe(true);
      expect(value).toBe(second);
      act(() => { chat.retry(); chat.retry(); });
      expect(calls.length).toBe(i + 2);
    }
    await act(async () => finish(Response.json({ id: "t1" })));
    expect(value).toBe(second);
    expect(chat.failure).toBeUndefined();
    act(() => edit("Next"));
    act(() => chat.submit());
    expect(chat.asking).toBe(true);
    expect(calls.length).toBe(3);
    for (const call of calls) expect(call).toEqual([`/api/profiles/${slug}/tickets/t_sample/chat`,
      { text: first, typed: true, fresh: true, restartEligible: true, requestId: expect.any(String) }]);
  } finally {
    act(() => root.unmount());
    globalThis.fetch = original;
  }
});

test.each(["empty", "edited then erased", "away", "unknown"])("late ticket failure with composer %s", async mode => {
  const original = globalThis.fetch;
  let finish!: () => void;
  let count = 0;
  globalThis.fetch = (async () => {
    count++;
    await new Promise<void>(resolve => { finish = resolve; });
    if (mode === "unknown") throw new Error("Disconnected");
    return Response.json({ error: "refused" }, { status: 409 });
  }) as unknown as typeof fetch;
  const root = createRoot(document.createElement("div"));
  const nothing = () => {};
  let chat!: ReturnType<typeof useChatSend>;
  const restored: unknown[] = [];
  function Host({ slug, draft }: { slug: string; draft: string }) {
    chat = useChatSend({
      commands: null, draft, images: { clearError: nothing } as any, onError: nothing, running: false,
      setDraft: v => restored.push(v), setPending: nothing, setUndo: nothing, setUndone: nothing,
      slug, stickToBottom: { current: true }, stopping: false, ticket: { id: "same" } as any,
    });
    return null;
  }
  const show = (draft: string, slug = "sample") => act(() => root.render(createElement(Host, { slug, draft })));
  try {
    show("First");
    act(() => chat.submit());
    show("");
    if (mode === "edited then erased") { show("Second"); show(""); }
    if (mode === "away") show("Private", "other");
    await act(async () => finish());
    if (mode === "away") {
      expect(chat.failure).toBeUndefined();
      show("");
    }
    expect(restored).toEqual(mode === "empty" ? ["", "First"] : [""]);
    expect(chat.failure?.text).toBe(mode === "empty" ? undefined : "First");
    if (mode === "unknown") expect(chat.failure?.reason).toContain("Retry is safe");
    expect(count).toBe(1);
    act(() => chat.dismiss());
  } finally {
    act(() => root.unmount());
    globalThis.fetch = original;
  }
});

test("picked handles follow edits and disappear when replaced or deleted", () => {
  const jay = { handle: "jay", id: "a" }, bee = { handle: "bee", id: "b" };
  const one = editDraft({ typed: "@" }, "@jay ", jay);
  const both = editDraft(one, "@bee before @jay ", bee);
  const copy = JSON.parse(JSON.stringify(both));
  expect(editDraft(copy, "Hello @Jay, @bee and @jay")).toMatchObject({ mentions: [jay, bee] });
  expect(editDraft(copy, "@bee instead of @jaybird")).toMatchObject({ mentions: [bee] });
  expect(editDraft(copy, "mail@jay.com and @bee/pkg")).toEqual({ typed: "mail@jay.com and @bee/pkg" });
  expect(editDraft(copy, "")).toEqual({ typed: "" });
  expect(editDraft("old @", "old @jay ", jay)).toMatchObject({ noRestart: true, mentions: [jay] });
});

test.each(["submit", "sendFresh", "edited"] as const)("picked mentions survive refusal and stay off quick replies (%s)", async action => {
  const mentions = [{ handle: "jay", id: "a" }, { handle: "bee", id: "b" }];
  const original = { typed: "@jay and @bee", mentions };
  const { useState } = await import("react");
  let chat!: ReturnType<typeof useChatSend>;
  let edit!: () => void;
  let value: unknown;
  const nothing = () => {};
  function Host() {
    const [draft, setDraft] = useState<import("./useChatSend").ChatDraft>(original);
    edit = () => setDraft({ typed: "new message" });
    value = draft;
    chat = useChatSend({
      commands: null, draft, images: { clearError: nothing } as any, onError: nothing, running: false, setDraft,
      setPending: nothing, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: "picked" } as any,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const saved = globalThis.fetch;
  try {
    act(() => root.render(createElement(Host)));
    await act(async () => { await chat.send("reply", { draft: false }); });
    expect(sent.at(-1).mentions).toBeUndefined();
    let finish!: (r: Response) => void;
    globalThis.fetch = (async (_: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Promise<Response>(resolve => { finish = resolve; });
    }) as unknown as typeof fetch;
    act(() => action === "sendFresh" ? chat.sendFresh() : chat.submit());
    if (action === "edited") act(edit);
    await act(async () => finish(Response.json({ error: "stale" }, { status: 409 })));
    expect(sent.at(-1).mentions).toEqual(mentions);
    if (action === "edited") {
      expect(value).toEqual({ typed: "new message" });
      act(() => chat.retry());
      expect(sent.at(-1).mentions).toEqual(mentions);
      await act(async () => finish(Response.json({ id: "t1" })));
      expect(value).toEqual({ typed: "new message" });
    } else expect(value).toEqual(original);
  } finally {
    globalThis.fetch = saved;
    act(() => root.unmount());
  }
});

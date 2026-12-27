// A message the user sent is kept until the board has it: after a failed line, a reload, a dropped app and in two tabs.
// The board's half (a repeated id goes in once) is test/contract/chat-sent-once.test.ts.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
type Hook = typeof import("./useChatSend");
type Draft = import("./useChatSend").ChatDraft;

const SAFE = "This may not have been sent. Retry is safe: it won't go in twice.";
type Call = { text: string; requestId: string; signal?: AbortSignal; answer: (r: Response) => Promise<void>; lost: () => Promise<void> };
let calls: Call[] = [];
/** The board's answer to a message it took; `more`: what else its ticket says. */
const ok = (more = {}) => Response.json({ id: "t1", ...more }, { status: 202 });
/** The chat as the board has it, newest last, given out `PAGE` entries at a time. */
let history: object[] = [];
let asked = 0;
const PAGE = 3;
const original = globalThis.fetch;
const open: (() => void)[] = [];
beforeEach(() => {
  localStorage.clear();
  calls = [];
  history = [];
  asked = 0;
  globalThis.fetch = ((url: string, init: RequestInit = {}) => {
    if (url.includes("/conversation")) {
      asked++;
      const end = Number(new URL(url, location.href).searchParams.get("before") ?? history.length), start = Math.max(0, end - PAGE);
      return Promise.resolve(Response.json({ entries: history.slice(start, end), start, total: history.length, title: null }));
    }
    if (!url.endsWith("/chat")) return Promise.resolve(Response.json({}));
    return new Promise<Response>((yes, no) => {
      init.signal?.addEventListener("abort", () => no(init.signal!.reason));
      calls.push({ ...JSON.parse(String(init.body)), signal: init.signal,
        answer: (r) => act(async () => yes(r)), lost: () => act(async () => no(new TypeError("Load failed"))) });
    });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  open.splice(0).forEach((close) => close());
  jest.useRealTimers();
  globalThis.fetch = original;
});

/** A page opened anew: its own copy of the sending code, as after a reload or in another tab; only storage is shared. */
async function page(ticket = "t1") {
  for (const f of ["./useChatSend", "./SendRecovery"]) delete require.cache[require.resolve(f)];
  const { useChatSend }: Hook = await import("./useChatSend");
  let pending: { text: string }[] = [];
  let chat!: ReturnType<Hook["useChatSend"]>, draft!: Draft, type!: (d: Draft) => void;
  const errors: string[] = [];
  const nothing = () => {};
  function Host() {
    [draft, type] = useState<Draft>({ typed: "" });
    const [ps, setPending] = useState<any[]>([]);
    pending = ps;
    chat = useChatSend({ commands: null, draft, images: { clearError: nothing } as any, onError: (m) => errors.push(m), running: false, setDraft: type,
      setPending, setUndo: nothing, setUndone: nothing, slug: "b", stickToBottom: { current: true }, stopping: false, ticket: { id: ticket } as any });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Host)));
  let gone = false;
  const close = () => { if (!gone) { gone = true; act(() => root.unmount()); } };
  open.push(close);
  return {
    errors, close,
    get chat() { return chat; },
    get bubbles() { return pending.map((p) => p.text); },
    get text() { return typeof draft === "object" && "typed" in draft ? draft.typed : draft; },
    type: (text: string) => act(() => type({ typed: text })),
    submit: (text: string) => { act(() => type({ typed: text })); act(() => chat.submit()); },
    retry: () => act(() => { chat.retry(); }),
  };
}
const kept = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!);
const refused = (status = 409, error = "The ticket is stopping.") => Response.json({ error }, { status });
/** What the browser tells the other tabs about a change in storage. */
const tellTabs = () => act(async () => { window.dispatchEvent(Object.assign(new Event("storage"), { key: kept()[0] ?? null })); });

test("a failed send is still there after a reload, and Retry repeats its id", async () => {
  const a = await page();
  a.submit("Order the bags");
  expect(kept()).toHaveLength(1);
  await calls[0].lost();
  expect([a.chat.failure?.text, a.chat.failure?.reason]).toEqual(["Order the bags", SAFE]);
  a.close();
  const b = await page();
  expect([b.chat.failure?.text, b.chat.failure?.reason, b.text]).toEqual(["Order the bags", SAFE, ""]);
  expect((await page("t2")).chat.failure).toBeUndefined();
  b.retry();
  await calls[1].lost();
  b.retry();
  expect(calls.map((c) => [c.text, c.requestId])).toEqual(Array(3).fill(["Order the bags", calls[0].requestId]));
  await calls[2].answer(ok());
  expect([b.chat.failure, kept()]).toEqual([undefined, []]);
  expect((await page()).chat.failure).toBeUndefined();
});

test("a reload while sending: no box until the send must have ended, then the same id", async () => {
  jest.useFakeTimers();
  const a = await page();
  a.submit("Half way");
  a.close();
  const b = await page();
  expect(b.chat.failure).toBeUndefined();
  act(() => { jest.advanceTimersByTime(29_000); });
  expect(b.chat.failure).toBeUndefined();
  act(() => { jest.advanceTimersByTime(1_500); });
  expect([b.chat.failure?.text, b.chat.failure?.reason]).toEqual(["Half way", SAFE]);
  b.retry();
  expect(calls[1].requestId).toBe(calls[0].requestId);
});

test("a send gives up after 30 seconds", async () => {
  jest.useFakeTimers();
  const a = await page();
  a.submit("Anybody there");
  await act(async () => { jest.advanceTimersByTime(29_000); });
  expect(calls[0].signal?.aborted).toBe(false);
  await act(async () => { jest.advanceTimersByTime(1_000); });
  expect([calls[0].signal?.aborted, a.chat.failure?.reason]).toEqual([true, SAFE]);
});

test("a clear refusal: the words are back in the box, or the box keeps the reason and Retry is a new request", async () => {
  const a = await page();
  a.submit("Back to me");
  await calls[0].answer(refused());
  expect([a.text, a.chat.failure, kept(), a.errors]).toEqual(["Back to me", undefined, [], ["The ticket is stopping."]]);
  a.submit("First");
  a.type("Something else");
  await calls[1].answer(refused());
  expect([a.text, a.chat.failure?.text, a.chat.failure?.reason]).toEqual(["Something else", "First", "The ticket is stopping."]);
  a.close();
  const b = await page();
  expect(b.chat.failure?.reason).toBe("The ticket is stopping.");
  b.retry();
  expect(calls[2].requestId).not.toBe(calls[1].requestId);
});

test("a refusal after a lost answer keeps the id: the first try may have gone in", async () => {
  const a = await page();
  a.submit("Maybe there");
  await calls[0].lost();
  a.retry();
  await calls[1].answer(refused(403, "Sign in again."));
  expect(a.chat.failure?.reason).toBe(SAFE + " Sign in again.");
  a.retry();
  expect(calls[2].requestId).toBe(calls[0].requestId);
});

test("an answer that isn't the board's own is no refusal", async () => {
  const a = await page();
  a.submit("Through a gateway");
  await calls[0].answer(new Response("<html>Forbidden</html>", { status: 403 }));
  expect([a.text, a.chat.failure?.reason]).toEqual(["", SAFE]);
});

test("the board's own words stand beside the promise, also after a 500", async () => {
  const a = await page();
  a.submit("No room");
  await calls[0].answer(refused(500, "No space left on the disk"));
  expect([a.text, a.chat.failure?.reason]).toEqual(["", SAFE + " No space left on the disk"]);
  a.retry();
  expect(calls[1].requestId).toBe(calls[0].requestId);
  // An answer without words of the board's says nothing more.
  await calls[1].answer(Response.json({}, { status: 500 }));
  expect(a.chat.failure?.reason).toBe(SAFE);
});

test("two tabs: one's send is no failure in the other, and what one settles is gone in both", async () => {
  const a = await page(), b = await page();
  a.submit("Shared");
  await tellTabs();
  expect(b.chat.failure).toBeUndefined();
  await calls[0].lost();
  await tellTabs();
  expect([a, b].map((p) => p.chat.failure?.text)).toEqual(["Shared", "Shared"]);
  b.retry();
  await tellTabs();
  expect(a.chat.failure?.busy).toBe(true);
  await calls[1].answer(ok());
  await tellTabs();
  expect([a, b].map((p) => p.chat.failure)).toEqual([undefined, undefined]);
  expect(calls[1].requestId).toBe(calls[0].requestId);
});

test("Dismiss lets go of the message for good", async () => {
  const a = await page();
  a.submit("Never mind");
  await calls[0].lost();
  act(() => a.chat.dismiss());
  expect([a.chat.failure, kept()]).toEqual([undefined, []]);
});

test("a tapped reply is kept too when its answer is lost; a form's answers stay in the form", async () => {
  const a = await page();
  act(() => { a.chat.send("The round one", { draft: false }); });
  await calls[0].lost();
  expect([a.chat.failure?.text, a.chat.failure?.mode.typed, a.errors]).toEqual(["The round one", false, []]);
  a.retry();
  expect(calls[1].requestId).toBe(calls[0].requestId);
  await calls[1].answer(ok());
  act(() => { a.chat.send("No", { draft: false }); });
  await calls[2].answer(refused());
  act(() => { a.chat.send("My answers: 1", { draft: false, form: true }); });
  await calls[3].lost();
  expect([a.chat.failure, a.text, a.errors, kept()]).toEqual([undefined, "", ["The ticket is stopping.", "The board isn't answering."], []]);
});

test("a failure an older page kept for this tab is taken over, without the promise", async () => {
  sessionStorage.setItem("b/t1.failed", JSON.stringify({ v: [{ text: "From before", mode: { expectedFace: "teammate:pip" }, reason: "x", uncertain: true }], at: Date.now() }));
  const a = await page();
  expect([a.chat.failure?.text, a.chat.failure?.reason]).toEqual(["From before", "Delivery unknown. Check chat history before retrying."]);
  expect([sessionStorage.length, kept().length]).toEqual([0, 1]);
});

const REMOVED = "This went in earlier and was removed since.";
const BLIND = "Delivery unknown. Check chat history before retrying.";
const WENT = "2026-12-24T10:00:00.000Z";
const said = (text: string, at: string, more = {}) => ({ uuid: text + at, at, role: "user", kind: "text", text, ...more });
/** Sends `text`, loses the answer and presses Retry, which the board answers as a repeat. */
async function repeated(text: string, more = {}) {
  const a = await page();
  a.submit(text);
  await calls.at(-1)!.lost();
  a.retry();
  await calls.at(-1)!.answer(ok({ sentBefore: WENT, ...more }));
  await act(async () => { await Bun.sleep(5); });
  return a;
}

test("a repeat of a message that was removed since says so, and sends it again only as a new message", async () => {
  // The same words from long ago are another message.
  history = [said("Print it", "2026-12-20T10:00:00.000Z"), said("Other", "2026-12-24T09:00:00.000Z")];
  const a = await repeated("Print it");
  expect([a.chat.failure?.reason, a.chat.failure?.busy, a.bubbles, kept().length]).toEqual([REMOVED, false, [], 1]);
  a.close();
  const b = await page();
  expect(b.chat.failure?.reason).toBe(REMOVED);
  b.retry();
  expect(calls[2].requestId).not.toBe(calls[0].requestId);
  await calls[2].lost();
  expect(b.chat.failure?.reason).toBe(SAFE);
  b.retry();
  expect(calls[3].requestId).toBe(calls[2].requestId);
  await calls[3].answer(ok());
  expect([b.chat.failure, b.bubbles, kept()]).toEqual([undefined, ["Print it"], []]);
});

test("a repeat of a message that is waiting, in the chat or further up in a long one: the box goes, no Sending bubble", async () => {
  const later = Array.from({ length: 7 }, (_, i) => said(`Later ${i}`, `2026-12-24T1${i + 1}:00:00.000Z`));
  for (const [more, chat] of [
    [{ queued: [{ id: "q", text: "Print it", at: WENT, state: "unsent" }] }, []],
    [{}, [said("Print it", "2026-12-24T09:59:59.000Z")]],
    [{}, [said("Print it", "2026-12-24T10:00:01.000Z"), ...later]],
    [{ guestTurn: "g_1", guestTurns: [{ id: "g_1" }] }, []],
  ] as const) {
    history = [...chat];
    const a = await repeated("Print it", more);
    expect([a.chat.failure, a.bubbles, kept()]).toEqual([undefined, [], []]);
    a.close();
  }
});

test("a repeat the page can't settle is never called removed", async () => {
  // At work: it may have been read and not saved yet.
  expect((await repeated("At work", { running: true })).chat.failure?.reason).toBe(SAFE);
  localStorage.clear();
  // Folded away in the chat before a hand-over.
  history = [said("Earlier", "2026-12-24T11:00:00.000Z", { kind: "board", handoff: {} })];
  let a = await repeated("Handed over");
  expect([a.chat.failure?.text, a.chat.failure?.reason]).toEqual(["Handed over", BLIND]);
  a.close();
  localStorage.clear();
  // Further up than the page looks.
  history = Array.from({ length: 100 }, (_, i) => said(`Later ${i}`, "2026-12-24T11:00:00.000Z"));
  asked = 0;
  a = await repeated("Far up");
  expect([a.chat.failure?.reason, asked]).toEqual([BLIND, 10]);
});

test("after 7 days the promise goes, also in a page that stayed open", async () => {
  jest.useFakeTimers();
  const a = await page();
  a.submit("Last week");
  await calls[0].lost();
  const day = 24 * 3_600_000;
  act(() => { jest.advanceTimersByTime(6.9 * day); });
  expect(a.chat.failure?.reason).toBe(SAFE);
  act(() => { jest.advanceTimersByTime(0.2 * day); });
  expect(a.chat.failure?.reason).toBe(BLIND);
});

test("a computer that slept through the 7 days: the first Retry only says so", async () => {
  const a = await page();
  a.submit("Slept");
  await calls[0].lost();
  const now = Date.now;
  Date.now = () => now() + 8 * 24 * 3_600_000;
  try {
    a.retry();
    expect([calls.length, a.chat.failure?.reason]).toEqual([1, BLIND]);
    await act(async () => {});
    a.retry();
    expect(calls).toHaveLength(2);
  } finally {
    Date.now = now;
  }
});

test("only the board's own answer confirms a message", async () => {
  const a = await page();
  a.submit("Through a gateway");
  await calls[0].answer(new Response("<html>Welcome</html>"));
  expect([a.chat.failure?.reason, a.bubbles, kept().length]).toEqual([SAFE, [], 1]);
});

test("the box names what waits behind it only where it is told to, and keeps its own Retry and Dismiss", async () => {
  const { SendRecovery } = await import("./SendRecovery");
  const failure = { id: "1", text: "First", mode: {}, reason: SAFE, uncertain: true, since: 0, at: 0 };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  open.push(() => act(() => root.unmount()));
  const shown = async (others?: string[]) => {
    await act(async () => root.render(createElement(SendRecovery, { failure, others, retry() {}, dismiss() {}, disabled: false, focus() {} })));
    return document.querySelector(".send-recovery")!.textContent;
  };
  expect(await shown()).toBe(`${SAFE}FirstRetryDismiss`);
  expect(await shown([])).toBe(`${SAFE}FirstRetryDismiss`);
  expect(await shown(["Second"])).toBe(`${SAFE}First1 more waits behind it: SecondRetryDismiss`);
  expect(await shown(["Second", "Third"])).toBe(`${SAFE}First2 more wait behind it: SecondRetryDismiss`);
});

test("a quick second tap on Retry or Dismiss doesn't reach the next unsent message", async () => {
  const { SendRecovery } = await import("./SendRecovery");
  const waiting = (id: string) => ({ id, text: id, mode: {}, reason: SAFE, uncertain: true, since: 0, at: 0 });
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  open.push(() => act(() => root.unmount()));
  let left: string[] = [], retried: string[] = [];
  const draw = () => act(async () => root.render(createElement(SendRecovery, { failure: left.length ? waiting(left[0]) : undefined, disabled: false, focus() {},
    retry() { retried.push(left.shift()!); }, dismiss() { left.shift(); } })));
  const tap = async (label: string) => {
    await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
    await draw();
  };
  const later = () => act(() => Bun.sleep(750));

  // The first to appear has no wait.
  left = ["eggs", "milk", "flour"];
  await draw();
  await tap("Dismiss");
  await tap("Dismiss");
  expect(left).toEqual(["milk", "flour"]);
  expect([...document.querySelectorAll("button")].map((b) => b.disabled)).toEqual([false, false]);
  await later();
  await tap("Retry");
  await tap("Retry");
  expect([retried, left]).toEqual([["milk"], ["flour"]]);
  await later();
  await tap("Retry");
  expect([retried, left]).toEqual([["milk", "flour"], []]);
  // Nothing was left: the next one that fails is no second tap's target.
  left = ["bags"];
  await draw();
  await tap("Dismiss");
  expect(left).toEqual([]);
});

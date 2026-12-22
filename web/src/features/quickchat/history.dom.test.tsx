import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { Profile } from "../../lib/api";

GlobalRegistrator.register();
let source: EventSource;
const originalFetch = globalThis.fetch;
const originalEvents = globalThis.EventSource;
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  EventSource: class {
    constructor() { source = this as unknown as EventSource; }
    close() {}
  },
  fetch: async (url: string) => {
    if (url.includes("/conversation")) {
      const request = Promise.withResolvers<Response>();
      reads.push({ url, ...request });
      return request.promise;
    }
    return Response.json(url.endsWith("/undo") ? {} : { chats: [{ id: chat, title: chat, face: "teammate:pip" }], next: null });
  },
});
afterAll(() => {
  Object.assign(globalThis, { fetch: originalFetch, EventSource: originalEvents });
  return GlobalRegistrator.unregister();
});
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QuickChatPane } = await import("./QuickChat");
const host = document.body.appendChild(document.createElement("div"));
let root: ReturnType<typeof createRoot>;
let chat = "Alpha";
const reads: (PromiseWithResolvers<Response> & { url: string })[] = [];
afterEach(() => {
  act(() => root.unmount());
  reads.length = 0;
  localStorage.clear();
});
async function open(slug = "sample", id = "Alpha", extra: string[] = []) {
  chat = id;
  root = createRoot(host);
  await act(async () => root.render(createElement(QuickChatPane, {
    profile: { slug } as Profile, ai: "teammate:pip", ais: [{ id: "teammate:pip", name: "Pip", teammate: "pip", kind: "claude" } as any, ...extra.map(name => ({ id: "teammate:" + name.toLowerCase(), name, teammate: name.toLowerCase(), kind: "claude" }))], phone: true,
    onChoose() {}, onSwitchAi() {}, onOpenTicket() {},
  })));
}
const reconnect = () => act(() => {
  source.onerror!(new Event("error"));
  source.onopen!(new Event("open"));
});
const fail = (i = -1) => act(async () => reads.at(i)!.reject(new Error("offline")));
const reply = (text: string, start = 0, i = -1) => act(async () => reads.at(i)!.resolve(Response.json({
  entries: text ? [{ uuid: text, text, at: new Date().toISOString(), role: "user", kind: "text" }] : [], start,
})));
function twice(label: string) {
  const b = Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes(label))!;
  act(() => { b.click(); b.click(); });
}
const log = () => host.querySelector(".qc-thread")!.textContent!;
test("failed first read offers retry, only successful empty reads show guidance", async () => {
  await open();
  expect(log()).toContain("Loading the conversation");
  await fail();
  expect(log()).not.toContain("No ticket needed");
  expect(log()).toContain("Couldn't load messages");
  const count = reads.length;
  twice("Retry");
  expect(reads).toHaveLength(count + 1);
  expect(reads.at(-1)!.url).toEndWith("/sample/chats/Alpha/conversation");
  await reply("");
  expect(log()).toContain("No ticket needed");
});
test("failed earlier page retries once at the same offset", async () => {
  await open();
  await reply("Latest", 1);
  twice("Load earlier");
  await fail();
  expect(log()).toContain("Couldn't load earlier messages");
  expect(log()).toContain("Latest");
  twice("Retry");
  expect(reads.filter(r => r.url.endsWith("/Alpha/conversation?before=1"))).toHaveLength(2);
  await reply("Oldest");
  expect(log().match(/Oldest/g)).toHaveLength(1);
  expect(log()).not.toContain("Retry");
});
test("refresh keeps history and ignores reversed successes and failures", async () => {
  await open();
  await reply("Latest");
  reconnect();
  await fail();
  expect(log()).toContain("Couldn't refresh messages");
  expect(log()).toContain("Latest");
  twice("Retry");
  reconnect();
  reconnect();
  await reply("Newest");
  await fail(-2);
  await reply("Stale", 0, -3);
  expect(log()).toContain("Newest");
  expect(log()).not.toMatch(/Retry|Stale/);
});
test("delayed replies stay with the original chat and board", async () => {
  await open();
  const first = reads.length - 1;
  act(() => root.unmount());
  await open("sample", "Bravo");
  const second = reads.length - 1;
  act(() => root.unmount());
  await open("other", "Bravo");
  expect(reads.at(-1)!.url).toEndWith("/other/chats/Bravo/conversation");
  await reply("Current");
  await fail(first);
  await reply("Stale", 0, second);
  expect(log()).toContain("Current");
  expect(log()).not.toMatch(/Retry|Stale/);
});
test("refresh replacing the first visible entry invalidates a pending earlier page", async () => {
  await open();
  await reply("Latest", 1);
  twice("Load earlier");
  reconnect();
  await reply("Replacement", 0);
  await reply("Obsolete", 0, -2);
  expect(log()).toContain("Replacement");
  expect(log()).not.toMatch(/Retry|Obsolete|Load earlier/);
});
test("keyboard Retry hands focus back to the composer", async () => {
  await open();
  await fail();
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Retry loading messages"]')!;
  button.focus();
  twice("Retry");
  await reply("Recovered");
  expect(document.activeElement?.tagName).toBe("TEXTAREA");
});
test("a refresh error shrinking the log is not a new message", async () => {
  await open();
  await reply("Latest");
  const scroller = host.querySelector(".chat-log")!;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 1200 },
    clientHeight: { get: () => host.querySelector(".qc-read-error") ? 400 : 480 },
  });
  act(() => scroller.dispatchEvent(new Event("scroll")));
  reconnect();
  await fail();
  await act(async () => scroller.dispatchEvent(new Event("load")));
  expect(host.querySelector(".jump-latest.fresh")).toBeNull();
});

test("the jump arrow floats over the log, and a growing composer is not a new reply", async () => {
  await open();
  await reply("Latest");
  const scroller = host.querySelector(".chat-log")!;
  let height = 480;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 1200 },
    clientHeight: { get: () => height },
  });
  Object.defineProperty(scroller, "scrollTop", { writable: true, value: 720 });
  // The ticket chat's zero-height anchor, there with and without the arrow.
  const anchor = scroller.nextElementSibling!;
  const arrow = () => anchor.querySelector("button");
  expect(anchor.className).toBe("chat-jump");
  act(() => scroller.dispatchEvent(new Event("scroll")));
  expect(arrow()).toBeNull();
  scroller.scrollTop = 180;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  expect(scroller.nextElementSibling).toBe(anchor);
  const plain = () => {
    expect(arrow()?.className).toBe("jump-latest");
    expect(arrow()?.textContent).toBe("");
    expect(arrow()?.getAttribute("aria-label")).toBe("Jump to the latest message");
  };
  plain();
  height = 380;
  await act(async () => scroller.dispatchEvent(new Event("load")));
  plain();
  reconnect();
  await reply("Latest");
  plain();
  reconnect();
  await act(async () => reads.at(-1)!.resolve(Response.json({ start: 0, entries: [
    { uuid: "Latest", role: "user", text: "Latest", kind: "text" },
    { uuid: "reply", role: "assistant", text: "Roses", kind: "text" },
  ] })));
  expect(arrow()?.className).toBe("jump-latest fresh");
  expect(arrow()?.textContent).toBe("New");
  expect(arrow()?.getAttribute("aria-label")).toBe("New messages: jump to the latest");
  expect(scroller.scrollTop).toBe(180);
  scroller.scrollTop = 800;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  expect(arrow()).toBeNull();
});

test("unlinked history needs an explicit teammate before continuing", async () => {
  const previous = globalThis.fetch;
  const patches: unknown[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (init.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)));
      return Response.json({ id: "old", title: "Old work", face: "teammate:pip" });
    }
    if (url.includes("/chats?") && !url.includes("ai=")) return Response.json({
      chats: [{ id: "old", title: "Old work", face: "", goneTeammate: "Sam", updatedAt: new Date().toISOString() }], next: null,
    });
    return previous(url, init);
  }) as typeof fetch;
  const tap = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(b => b.textContent?.includes(label));
    expect(button, label).toBeDefined();
    await act(async () => { button!.click(); });
  };
  try {
    await open();
    await reply("Newer work");
    await tap("History");
    await tap("Chats without a teammate");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    await tap("Old work");
    await reply("Before removal");
    expect(log()).toContain("Before removal");
    expect(host.querySelector(".composer textarea")).toBeNull();
    expect(patches).toEqual([]);
    await tap("Continue with Pip");
    expect(patches).toEqual([{ ai: "teammate:pip", expectedFace: "" }]);
    expect(host.querySelector(".composer textarea")).not.toBeNull();
  } finally {
    globalThis.fetch = previous;
  }
});

test("recovered and legacy replies never borrow the new owner's name or receipt", async () => {
  await open("sample", "recovered", ["Mira"]);
  for (const [chatFace, name] of [["teammate:nova", null], [undefined, null], ["teammate:mira", "Mira"], ["teammate:pip", "Pip"]]) {
    if (chatFace !== "teammate:nova") await act(async () => { reconnect(); });
    await act(async () => reads.at(-1)!.resolve(Response.json({
      start: 0, entries: [
        { uuid: "ask", role: "user", kind: "text", text: "Question", chatFace },
        { uuid: "answer", role: "assistant", kind: "text", text: "Answer", chatFace },
      ],
    })));
    expect(host.querySelector(".turn-name b")?.textContent).toBe(name ?? "Reply");
    expect(host.querySelector(".me-receipt")?.textContent.trim()).toBe(name ? "Seen by " + name : undefined);
  }
});

test("phone header keeps the teammate visible alongside labelled actions", async () => {
  await open();
  expect(host.querySelector(".qc-head .ai-who b")?.textContent).toContain("Pip");
  expect(host.querySelector('.qc-head [aria-label="History"]')).toBeTruthy();
  expect(host.querySelector('.qc-head [aria-label="New chat"]')).toBeTruthy();
});

test("opening a floating chat never changes board columns", async () => {
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  expect(css.match(/:has\(\.ai-chat\) \.bento-stack|:has\(\.ai-chat\) \.board/g)).toBeNull();
});

test("phone chat shows each step group as one line between the replies where it happened", async () => {
  await open();
  const entries = ["Checking", "Read", "Edit", "Ready", "Verify"].map((text, i) => ({
    uuid: String(i), at: "2026-12-20T10:00:00Z", chatFace: "teammate:pip", role: "assistant",
    kind: i === 0 || i === 3 ? "text" : "tool", text,
  }));
  await act(async () => reads.at(-1)!.resolve(Response.json({ entries, start: 0 })));
  expect(Array.from(host.querySelectorAll(".reply-text, details.steps-line .steps-text"), el => el.textContent?.trim()))
    .toEqual(["Checking", "Did 2 steps", "Ready", "Did 1 step"]);
});

test("subagents end their turn and are not counted as tools", async () => {
  await open();
  const at = "2026-12-20T10:00:00Z";
  const agent = { description: "review", toolUseId: "review-1", startedAt: at, endedAt: at, updatedAt: at,
    status: "done", steps: [{ kind: "text", text: "Checked alerts" }], stepCount: 2, chatIndex: 1, result: "All clear" };
  const entries = ["text", "agent", "tool", "text"].map((kind, i) => ({
    uuid: String(i), at, role: "assistant", chatFace: "teammate:pip", kind, text: ["Checking", "review", "Read", "Ready"][i],
    agent: kind === "agent" ? agent : undefined,
  }));
  await act(async () => reads.at(-1)!.resolve(Response.json({ entries, start: 0 })));
  expect(Array.from(host.querySelectorAll(".reply-text, .agent-name, .steps-text"), el => el.textContent?.trim()))
    .toEqual(["Checking", "Did 1 step", "Ready", "review"]);
  await act(async () => host.querySelector<HTMLElement>(".agent summary")!.click());
  expect(log()).toContain("All clear");
  act(() => host.querySelector<HTMLButtonElement>(".agent-more")!.click());
  expect(reads.at(-1)!.url).toContain("before=2&limit=1&stepBefore=1");
  await act(async () => reads.at(-1)!.resolve(Response.json({ entries: [{ agent: { ...agent, steps: [{ kind: "text", text: "Earlier" }] } }] })));
  expect(host.querySelector(".agent-steps")?.textContent).toBe("EarlierChecked alerts");
});

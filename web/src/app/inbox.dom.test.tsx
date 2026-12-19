import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
window.happyDOM.setInnerWidth(390);
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("../features/looks/builtin", () => ({ BOARD_LOOK: { id: "board" }, BUILTIN_LOOKS: [] }));
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { App } = await import("./App");

test("Inbox only claims empty after success and keeps rows on refresh failure", async () => {
  const original = globalThis.fetch;
  const requests: ((r: Response) => void)[] = [];
  const at = new Date().toISOString();
  const row = { profile: "west", profileName: "West", id: "t_one", title: "Review West",
    attention: { kind: "review", label: "Ready", since: at } };
  globalThis.fetch = (async (url: string) => {
    const path = new URL(url, location.href).pathname;
    if (path === "/api/inbox") return new Promise<Response>(resolve => requests.push(resolve));
    if (path === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (path.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (path.endsWith("/alerts")) return Response.json({ waiting: [
      { id: "first", board: "east", tickets: 1, oneLine: "Urgent issue", at, reminders: 0 },
    ], handled: [], open: 1 });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const wait = async (ready: () => unknown) => {
    for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(10);
    expect(!!ready()).toBe(true);
  };
  const tab = () => document.querySelector<HTMLButtonElement>(".pn-item:nth-child(2)");
  const retry = () => document.querySelector<HTMLButtonElement>(".inbox-notice button");
  const content = () => document.querySelector(".phone-inbox")?.textContent ?? "";
  const fail = () => requests.shift()!(new Response("", { status: 503 }));
  try {
    root.render(createElement(App));
    await wait(tab);
    tab()!.click();
    await wait(() => content().includes("Urgent issue"));
    expect(content()).not.toContain("Nothing needs");
    expect(content()).not.toContain("Needs you · 0");
    expect(content()).toContain("Loading");
    fail();
    await wait(retry);
    expect(content()).not.toContain("Nothing needs");
    expect(content()).toContain("Urgent issue");
    retry()!.click();
    retry()!.click();
    expect(requests).toHaveLength(1);
    await wait(() => content().includes("Retrying"));
    fail();
    await wait(() => retry()?.getAttribute("aria-disabled") === "false");
    retry()!.click();
    requests.shift()!(Response.json([row]));
    await wait(() => content().includes(row.title));
    expect(content()).toContain("Needs you · 1");
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(() => requests.length);
    fail();
    await wait(retry);
    expect(content()).toContain(row.title);
    expect(content()).toContain("refresh");
    retry()!.click();
    requests.shift()!(Response.json([]));
    await wait(() => content().includes("Nothing needs"));
    expect(content()).toContain("Needs you · 0");
    expect(retry()).toBeNull();
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("late Inbox replies cannot replace a newer result or its status", async () => {
  const { useInbox } = await import("./useInbox");
  const { flushSync } = await import("react-dom");
  const original = globalThis.fetch;
  const replies: ((r: Response) => void)[] = [];
  globalThis.fetch = (() => new Promise<Response>(resolve => replies.push(resolve))) as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const timer = { current: null };
  let inbox!: ReturnType<typeof useInbox>;
  function Probe() {
    inbox = useInbox({ inboxTimer: timer, setInbox: () => {}, setInboxLoaded: () => {} });
    return null;
  }
  try {
    flushSync(() => root.render(createElement(Probe)));
    inbox.loadInbox();
    inbox.loadInbox();
    inbox.loadInbox();
    replies[2](Response.json([{ title: "Latest", snoozedUntil: "later" }]));
    for (let i = 0; i < 50 && inbox.inboxState !== "ready"; i++) await Bun.sleep(10);
    expect(inbox.snoozed[0]?.title).toBe("Latest");
    replies[0](Response.json([]));
    replies[1](new Response("", { status: 503 }));
    await Bun.sleep(10);
    expect(inbox.inboxState).toBe("ready");
    expect(inbox.snoozed[0]?.title).toBe("Latest");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

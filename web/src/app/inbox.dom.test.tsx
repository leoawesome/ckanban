import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import { settled, until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
window.happyDOM.setInnerWidth(390);
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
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
  const tab = () => [...document.querySelectorAll<HTMLButtonElement>(".phone-nav .pn-item")].find((b) => b.getAttribute("aria-label")?.startsWith("Inbox"));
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
    // The urgent card still waits, so the Inbox doesn't say that nothing does.
    await wait(() => !content().includes("Needs you"));
    expect(content()).toContain("Urgent issue");
    expect(content()).not.toContain("Nothing needs");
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
    await wait(() => inbox.inboxState === "ready");
    expect(inbox.snoozed[0]?.title).toBe("Latest");
    replies[0](Response.json([]));
    replies[1](new Response("", { status: 503 }));
    await settled(10);
    expect(inbox.inboxState).toBe("ready");
    expect(inbox.snoozed[0]?.title).toBe("Latest");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("a ticket with an urgent alert is one row and one count, and still shows while the alerts load", async () => {
  const original = globalThis.fetch;
  const at = new Date().toISOString();
  const row = (id: string, title: string) => ({ profile: "west", profileName: "West", id, title, attention: { kind: "reply", label: "New reply", since: at } });
  let alerts!: (r: Response) => void;
  globalThis.fetch = (async (url: string) => {
    const { pathname: path, search } = new URL(url, location.href);
    if (path === "/api/inbox") return Response.json([row("t_one", "Mantin kitchen"), row("t_two", "Quotation")]);
    if (path === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (path.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (path.endsWith("/alerts")) return search ? Response.json({ open: 2 }) : new Promise<Response>((resolve) => { alerts = resolve; });
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const tab = () => [...document.querySelectorAll<HTMLButtonElement>(".phone-nav .pn-item")].find((b) => b.getAttribute("aria-label")?.startsWith("Inbox"));
  const badge = () => tab()?.querySelector(".pn-badge")?.textContent;
  const rows = () => [...document.querySelectorAll(".phone-inbox :is(.inbox-title, .alert-text)")].map((e) => e.textContent);
  try {
    root.render(createElement(App));
    await wait(tab);
    tab()!.click();
    await wait(() => rows().length === 2);
    expect(rows()).toEqual(["Mantin kitchen", "Quotation"]);
    expect(badge()).toBe("2");
    alerts(Response.json({ waiting: [
      { id: "a1", board: "west", boardName: "West", ticketId: "t_one", tickets: 1, oneLine: "New reply from Mantin", at, reminders: 0 },
      { id: "a2", board: null, ticketId: null, tickets: 0, oneLine: "Browser logged out", at, reminders: 0 },
    ], handled: [], open: 2 }));
    await wait(() => rows().includes("New reply from Mantin"));
    expect(rows()).toEqual(["New reply from Mantin", "Browser logged out", "Quotation"]);
    expect(badge()).toBe("3");
    expect(tab()!.getAttribute("aria-label")).toBe("Inbox, 3 waiting, 2 urgent");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

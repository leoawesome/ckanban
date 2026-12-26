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
    if (path === "/api/inbox") return Response.json([row("t_one", "Willow Bay kitchen"), row("t_two", "Quotation")]);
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
    expect(rows()).toEqual(["Willow Bay kitchen", "Quotation"]);
    expect(badge()).toBe("2");
    alerts(Response.json({ waiting: [
      { id: "a1", board: "west", boardName: "West", ticketId: "t_one", tickets: 1, oneLine: "New reply from Willow Bay", at, reminders: 0 },
      { id: "a2", board: null, ticketId: null, tickets: 0, oneLine: "Browser logged out", at, reminders: 0 },
    ], handled: [], open: 2 }));
    await wait(() => rows().includes("New reply from Willow Bay"));
    expect(rows()).toEqual(["New reply from Willow Bay", "Browser logged out", "Quotation"]);
    expect(badge()).toBe("3");
    expect(tab()!.getAttribute("aria-label")).toBe("Inbox, 3 waiting, 2 urgent");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

/** The page with one ticket and one alert about no ticket, whose two loads fail while `down` says so. */
async function withFailing(down: { inbox: boolean; alerts: boolean }, check: (p: {
  text: () => string; lines: () => string[]; retry: () => HTMLButtonElement; label: () => string | null; asked: { inbox: number; alerts: number };
}) => Promise<void>) {
  const original = globalThis.fetch;
  const at = new Date().toISOString();
  const asked = { inbox: 0, alerts: 0 };
  // An error the board itself sends: without one, the page would say that the whole board is away.
  const no = () => Response.json({ error: "broken" }, { status: 500 });
  globalThis.fetch = (async (url: string) => {
    const { pathname: path, search } = new URL(url, location.href);
    if (path === "/api/inbox") {
      asked.inbox++;
      return down.inbox ? no() : Response.json([{ profile: "west", profileName: "West", id: "t_two", title: "Quotation", attention: { kind: "reply", label: "New reply", since: at } }]);
    }
    if (path === "/api/profiles") return Response.json([{ slug: "east", name: "East", path: "/demo" }]);
    if (path.endsWith("/tickets")) return Response.json({ tickets: [], doneTotal: 0 });
    if (path.endsWith("/alerts") && !search) {
      asked.alerts++;
      return down.alerts ? no() : Response.json({ waiting: [{ id: "a2", board: null, ticketId: null, tickets: 0, oneLine: "Browser logged out", at, reminders: 0 }], handled: [], open: 1 });
    }
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const tab = () => [...document.querySelectorAll<HTMLButtonElement>(".phone-nav .pn-item")].find((b) => b.textContent!.includes("Inbox"));
  const page = () => document.querySelector(".phone-inbox");
  try {
    root.render(createElement(App));
    await wait(tab);
    tab()!.click();
    await wait(page);
    await check({
      text: () => page()?.textContent ?? "",
      lines: () => [...page()!.querySelectorAll(".inbox-notice, .form-error")].map((e) => e.textContent!),
      retry: () => page()!.querySelector<HTMLButtonElement>(".inbox-notice button")!,
      label: () => tab()!.getAttribute("aria-label"),
      asked,
    });
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
}

test("Retry after both loads failed brings back the tickets and the urgent alerts, with one error line", async () => {
  const down = { inbox: true, alerts: true };
  await withFailing(down, async ({ text, lines, retry, label, asked }) => {
    await wait(() => asked.alerts && lines().length);
    expect(lines()).toEqual(["Couldn’t load tickets or urgent alerts.Retry"]);
    down.inbox = down.alerts = false;
    retry().click();
    await wait(() => text().includes("Quotation"));
    await wait(() => text().includes("Browser logged out"), 2000);
    expect(label()).toBe("Inbox, 2 waiting, 1 urgent");
    expect(lines()).toEqual([]);
  });
});

test("when only the urgent alerts fail, the Inbox says so with Retry, and doesn't ask for the tickets again", async () => {
  const down = { inbox: false, alerts: true };
  await withFailing(down, async ({ text, lines, retry, label, asked }) => {
    await wait(() => text().includes("Quotation") && lines().length);
    expect(lines()).toEqual(["Couldn’t load urgent alerts.Retry"]);
    const tickets = asked.inbox;
    down.alerts = false;
    retry().click();
    retry().click();
    await wait(() => text().includes("Browser logged out"), 2000);
    expect(label()).toBe("Inbox, 2 waiting, 1 urgent");
    expect(lines()).toEqual([]);
    expect(asked).toEqual({ inbox: tickets, alerts: 2 });
  });
});

test("urgent alerts that failed to load try again by themselves", async () => {
  const down = { inbox: false, alerts: true };
  await withFailing(down, async ({ text, lines, asked }) => {
    await wait(() => lines().length);
    down.alerts = false;
    await wait(() => text().includes("Browser logged out"), 6000);
    expect(lines()).toEqual([]);
    // One try of its own; coming back to the page asks again (not within 3 seconds).
    expect(asked.alerts).toBe(2);
    await Bun.sleep(3000);
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(() => asked.alerts === 3, 6000);
  });
}, 20_000);

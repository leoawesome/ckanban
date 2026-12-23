import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { until as wait } from "../lib/pageWait";

GlobalRegistrator.register({ url: "http://localhost/" });
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { CommandBar } = await import("./CommandBar");

test("incomplete searches keep partial answers and retry only failed sources", async () => {
  const original = globalThis.fetch;
  const requests: { source: string; query: string; reply: (data?: unknown) => void }[] = [];
  globalThis.fetch = ((url: string) => new Promise<Response>((resolve) => {
    const params = new URL(url, location.href).searchParams;
    requests.push({ source: params.get("scope") ?? "chat", query: params.get("q") ?? "",
      reply: data => resolve(data === undefined ? new Response("Unavailable", { status: 503 }) : Response.json(data)) });
  })) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const search = (value: string) => {
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const empty = { hits: [], total: 0, indexing: false };
  const done = [{ profile: "west", profileName: "West", title: "Quartz finished", id: "t_91", status: "done", body: "", summary: "" }];
  const retry = (source: string) => host.querySelector<HTMLButtonElement>(`button[aria-label*="${source}"]`)!;
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [],
      onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    await wait(() => requests.length === 1);
    requests[0].reply([]);
    search("Quartz");
    await wait(() => requests.length === 3);
    requests[2].reply(empty);
    requests[1].reply();
    await wait(() => host.textContent.includes("Nothing matches") || !!retry("Done"));
    expect(host.textContent).not.toContain("Nothing matches");
    expect(retry("Done").closest('[role="listbox"]')).toBeNull();
    retry("Done").click();
    await wait(() => requests.length === 4);
    expect(requests[3].source).toBe("done");
    expect(document.activeElement === host.querySelector("input")).toBe(true);
    expect(host.textContent).toContain("Searching");
    requests[3].reply(done);
    await wait(() => host.textContent.includes("Quartz finished"));
    search("Q");
    await wait(() => requests.length === 5);
    expect(requests[4].source).toBe("done");
    expect(host.textContent).not.toContain("Quartz finished");
    search("old");
    await wait(() => requests.length === 7);
    search("Quartz");
    await wait(() => requests.length === 9);
    expect(host.textContent).toContain("Quartz finished");
    requests[7].reply();
    requests[8].reply({ ...empty, total: 1, hits: [{ board: "west", ticketId: "t_2", title: "West chat", snippet: "Quartz", uuid: "a" }] });
    await wait(() => !!retry("Done") && host.textContent.includes("West chat"));
    expect(host.textContent).toContain("Quartz finished");
    search("absent");
    await wait(() => requests.length === 11);
    expect(host.textContent).not.toContain("West chat");
    requests[9].reply([]);
    requests[10].reply(empty);
    await wait(() => host.textContent.includes("Nothing matches"));
    requests[4].reply(done);
    requests[5].reply();
    requests[6].reply();
    search("Quartz");
    await wait(() => requests.length === 13);
    requests[11].reply(done);
    requests[12].reply();
    await wait(() => !!retry("chats"));
    expect(retry("Done")).toBeNull();
    expect(host.textContent).toContain("West chat");
    expect(host.textContent).toContain("Quartz finished");
    retry("chats").click();
    await wait(() => requests.length === 14);
    expect(requests[13].source).toBe("chat");
    requests[13].reply(empty);
    await wait(() => !host.textContent.includes("West chat"));
    expect(host.textContent).toContain("Quartz finished");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

test("all three failures have separate controls and retrying open tickets keeps the query", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (url: string) => {
    calls++;
    if (calls === 4 && url.includes("scope=open")) return Response.json([
      { profile: "west", profileName: "West", id: "t_2", title: "Jasper draft", status: "ready", body: "", summary: "" },
    ]);
    return new Response("Unavailable", { status: 503 });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [],
      onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    await wait(() => host.querySelector(".btn"));
    const input = host.querySelector("input")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Jasper");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    const retries = () => host.querySelectorAll<HTMLButtonElement>('button[aria-label^="Retry"]');
    await wait(() => retries().length >= 3);
    expect(retries().length).toBe(3);
    expect(host.textContent).not.toContain("Nothing matches");
    retries()[0].click();
    await wait(() => host.textContent.includes("Jasper draft"));
    expect(host.textContent).toContain("Jasper draft");
    expect(input.value).toBe("Jasper");
    expect(retries().length).toBe(2);
    expect(calls).toBe(4);
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

/** The bar with these open tickets, opened with words typed; the chat search answers when the test says so. */
async function opened(words: string, titles: string[], run: (o: { host: HTMLElement; chats: (total: number) => void; rows: () => string[]; key: (k: string) => void }) => Promise<void>) {
  const original = globalThis.fetch;
  let answer: (r: Response) => void = () => {};
  let asked = false;
  globalThis.fetch = (async (url: string) => {
    if (url.includes("chat-search")) return new Promise<Response>((resolve) => { asked = true; answer = resolve; });
    if (url.includes("scope=open")) return Response.json(titles.map((title, i) => ({ profile: "west", profileName: "West", id: `t_${i}`, title, status: "ready", updatedAt: `2026-12-${20 - i}`, body: "", summary: "" })));
    return Response.json([]);
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [], initial: words,
      onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    await wait(() => asked);
    await run({
      host,
      chats: (total) => answer(Response.json({ total, indexing: false, hits: total ? [{ board: "west", ticketId: "t_c", title: "West chat", snippet: words, uuid: "u", at: "", who: "you" }] : [] })),
      rows: () => [...host.querySelectorAll('[role="option"] .cmdbar-title')].map((o) => o.textContent!),
      key: (k) => host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })),
    });
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
}

test("words that came along are typed already; with chat messages the tickets stop at five, and More tickets opens the rest", async () => {
  const titles = Array.from({ length: 7 }, (_, i) => `Zircon ${i}`);
  await opened("zircon", titles, async ({ host, chats, rows, key }) => {
    expect(host.querySelector("input")!.value).toBe("zircon");
    const folded = [...titles.slice(0, 5), "More tickets"];
    // Folded before the chats answer too, so nothing above them moves.
    await wait(() => rows().length === 6);
    expect(rows()).toEqual(folded);
    chats(3);
    await wait(() => host.textContent!.includes("West chat"));
    expect(rows().slice(0, 6)).toEqual(folded);
    for (let i = 0; i < 5; i++) key("ArrowDown");
    await wait(() => host.querySelector('[aria-selected="true"]')!.textContent === "More tickets");
    key("Enter");
    await wait(() => rows().length === 8);
    expect(rows().slice(0, 7)).toEqual(titles);
    expect(host.querySelector('[aria-selected="true"]')!.textContent).toContain("Zircon 5");
  });
});

test("without chat messages every ticket is listed", async () => {
  const titles = Array.from({ length: 7 }, (_, i) => `Topaz ${i}`);
  await opened("topaz", titles, async ({ chats, rows }) => {
    await wait(() => rows().length === 6);
    chats(0);
    await wait(() => rows().length === 7);
    expect(rows()).toEqual(titles);
  });
});

test("titles with only the letters scattered wait for the chats, and show only when nothing else matches", async () => {
  await opened("mango", ["Confirm Nango"], async ({ host, chats, rows }) => {
    await wait(() => host.textContent!.includes("Searching"));
    await new Promise((r) => setTimeout(r, 50));
    expect(rows()).toEqual([]);
    chats(1);
    await wait(() => rows().length > 0);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain("West chat");
  });
  await opened("mang", ["Confirm Nango", "Mangos"], async ({ chats, rows }) => {
    chats(0);
    await wait(() => rows().length === 1);
    expect(rows()).toEqual(["Mangos"]);
  });
});

test("on a phone two tickets come before the chat messages, so they stay above the keyboard", async () => {
  window.happyDOM.setInnerWidth(390);
  try {
    await opened("garnet", ["Garnet 0", "Garnet 1", "Garnet 2"], async ({ host, chats, rows }) => {
      chats(1);
      await wait(() => host.textContent!.includes("West chat"));
      expect(rows().slice(0, 3)).toEqual(["Garnet 0", "Garnet 1", "More tickets"]);
    });
  } finally {
    window.happyDOM.setInnerWidth(1280);
  }
});

/** Each found ticket's title and place, as "Title: Place" (a hidden task's row: its main ticket's title). */
async function places(words: string, { tickets = [], inbox = [], rows = [] }: { tickets?: object[]; inbox?: object[]; rows?: object[] }) {
  const original = globalThis.fetch;
  let loaded = false;
  globalThis.fetch = (async (url: string) => {
    if (url.includes("chat-search")) return Response.json({ hits: [], total: 0, indexing: false });
    if (url.includes("scope=open")) { loaded = true; return Response.json(rows); }
    return Response.json([]);
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [{ slug: "east", name: "East" }, { slug: "west", name: "West" }] as any, current: "east", tickets: tickets as any, inbox: inbox as any,
      needYou: new Map(), actions: [], initial: words, onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    await wait(() => loaded && !host.textContent!.includes("Searching"));
    return Object.fromEntries([...host.querySelectorAll('[role="option"]')].filter((o) => o.querySelector(".cmdbar-status"))
      .map((o) => [o.querySelector(".cmdbar-title")!.textContent!, o.querySelector(".cmdbar-status")!.textContent!]));
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
}

const asks = { kind: "questions", label: "Answer 1 question", since: "2026-12-20" };

test("this board's tickets say the place their card sits in", async () => {
  const t = (id: string, status: string, more: object = {}) => ({ id, title: `Opal ${id}`, status, order: 1, updatedAt: "2026-12-20", body: "", prUrl: null, ...more });
  expect(await places("opal", { tickets: [
    t("tracked", "review", { tracking: { on: true } }),
    t("tracked due", "review", { tracking: { on: true }, attention: asks }),
    t("tracked queued", "ready", { tracking: { on: true } }),
    t("check", "review", { attention: asks }),
    t("planning waits", "planning", { attention: asks }),
    t("planning snoozed", "planning", { attention: null, snoozed: { until: "2026-12-30", attention: asks } }),
    t("planning runs", "planning", { running: true }),
    t("works", "in_progress", { running: true }),
    t("queued", "ready"),
    t("idea", "backlog"),
    t("family", "planning", { main: true, familyWorking: 2 }),
    t("family tracked", "review", { main: true, familyWorking: 2, tracking: { on: true } }),
    t("family check", "review", { main: true, familyWorking: 2 }),
    t("finished", "done"),
    t("finished runs", "done", { running: true }),
  ] })).toEqual({
    "Opal tracked": "Tracking", "Opal tracked due": "Need me", "Opal tracked queued": "Queued", "Opal check": "Need me", "Opal planning waits": "Need me",
    "Opal planning snoozed": "Planning", "Opal planning runs": "Running", "Opal works": "In Progress", "Opal queued": "Queued", "Opal idea": "Backlog",
    "Opal family": "In Progress", "Opal family tracked": "In Progress", "Opal family check": "Need me", "Opal finished": "Done", "Opal finished runs": "Done",
  });
});

test("another board's tickets say it too, from the Inbox list and the row", async () => {
  const r = (id: string, status: string, more: object = {}) => ({ profile: "west", profileName: "West", id, title: `Beryl ${id}`, status, running: false, updatedAt: "2026-12-20", body: "", summary: "", prUrl: null, ...more });
  const i = (id: string, profile = "west") => ({ profile, profileName: "", id, title: "", attention: asks });
  expect(await places("beryl", {
    // The same id waiting on another board says nothing about this one.
    inbox: [i("tracked due"), i("check"), i("planning waits"), i("planning runs"), i("idea", "north")],
    rows: [
      r("tracked", "review", { tracking: true }), r("tracked due", "review", { tracking: true }), r("tracked queued", "ready", { tracking: true }),
      r("tracked works", "in_progress", { tracking: true }), r("check", "review"), r("planning waits", "planning"), r("planning snoozed", "planning"),
      r("planning runs", "planning", { running: true }), r("queued", "ready"), r("idea", "backlog"), r("family", "planning", { familyWorks: true }),
      r("family tracked", "review", { familyWorks: true, tracking: true }), r("family check", "review", { familyWorks: true }),
    ],
  })).toEqual({
    "Beryl tracked": "Tracking", "Beryl tracked due": "Need me", "Beryl tracked queued": "Queued", "Beryl tracked works": "In Progress", "Beryl check": "Need me",
    "Beryl planning waits": "Need me", "Beryl planning snoozed": "Planning", "Beryl planning runs": "Running", "Beryl queued": "Queued", "Beryl idea": "Backlog",
    "Beryl family": "In Progress", "Beryl family tracked": "In Progress", "Beryl family check": "Need me",
  });
});

test("a hidden task's row says where its main ticket's card sits, the ticket it opens", async () => {
  const task = (id: string, main: string) => ({ profile: "west", profileName: "West", id, title: "Peridot step", status: "review", running: true, updatedAt: "2026-12-20", body: "", summary: "", prUrl: null, mainTicket: { id: main, title: `Main ${main}` } });
  expect(await places("peridot", { rows: [
    task("t_1", "m1"), task("t_2", "m2"),
    { profile: "west", profileName: "West", id: "m1", title: "Main m1", status: "review", running: false, tracking: true, updatedAt: "2026-12-20", body: "", summary: "", prUrl: null },
  ] })).toEqual({
    // m2 isn't among the open tickets: it is Done.
    "Main m1via Peridot step": "Tracking", "Main m2via Peridot step": "Done",
  });
});

test("a found chat's text starts near the word on a phone, and as sent on a computer", async () => {
  const original = globalThis.fetch;
  const snippet = "…so the printer can start on Monday, and the order for the round stamp goes out with the wheat logo on both sides of the bag…";
  globalThis.fetch = (async (url: string) => Response.json(new URL(url, location.href).searchParams.get("scope") ? []
    : { hits: [{ board: "east", ticketId: "t_1", title: "Bags", snippet, uuid: "a", who: "you" }], total: 1, indexing: false })) as unknown as typeof fetch;
  const noop = () => {};
  const wide = window.innerWidth;
  try {
    for (const [width, starts] of [[390, "…for the round stamp goes out"], [1280, "…so the printer can start"]] as const) {
      window.happyDOM.setInnerWidth(width);
      const host = document.body.appendChild(document.createElement("div"));
      const root = createRoot(host);
      root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [], onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
      const input = await wait(() => host.querySelector("input"));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "stamp");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const text = await wait(() => host.querySelector(".cmdbar-chat-text"));
      expect(text.textContent).toStartWith(`You ${starts}`);
      expect(text.querySelector("mark")?.textContent).toBe("stamp");
      root.unmount();
      host.remove();
    }
  } finally {
    window.happyDOM.setInnerWidth(wide);
    globalThis.fetch = original;
  }
});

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
      reply: data => resolve(data === undefined ? Response.json({ error: "Unavailable" }, { status: 503 }) : Response.json(data)) });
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
    expect(retry("Done")).toBeTruthy();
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
    return Response.json({ error: "Unavailable" }, { status: 503 });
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

/** Each found ticket's title and place, as "Title: Place". */
async function places(words: string, { tickets = [], inbox = [], snoozed = [], rows = [] }: { tickets?: object[]; inbox?: object[]; snoozed?: object[]; rows?: object[] }) {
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
    root.render(createElement(CommandBar, { profiles: [{ slug: "east", name: "East" }, { slug: "west", name: "West" }] as any, current: "east", tickets: tickets as any, inbox: inbox as any, snoozed: snoozed as any,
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
    "Opal planning snoozed": "Tracking", "Opal planning runs": "Running", "Opal works": "In Progress", "Opal queued": "Queued", "Opal idea": "Backlog",
    "Opal family": "In Progress", "Opal family tracked": "In Progress", "Opal family check": "In Progress", "Opal finished": "Done", "Opal finished runs": "Done",
  });
});

test("another board's tickets say it too, from the Inbox list and the row", async () => {
  const r = (id: string, status: string, more: object = {}) => ({ profile: "west", profileName: "West", id, title: `Beryl ${id}`, status, running: false, updatedAt: "2026-12-20", body: "", summary: "", prUrl: null, ...more });
  const i = (id: string, profile = "west") => ({ profile, profileName: "", id, title: "", attention: asks });
  expect(await places("beryl", {
    // The same id waiting on another board says nothing about this one.
    inbox: [i("tracked due"), i("check"), i("planning waits"), i("planning runs"), i("idea", "north")],
    snoozed: [{ ...i("planning snoozed"), snoozedUntil: "2026-12-30T00:00:00.000Z" }],
    rows: [
      r("tracked", "review", { tracking: true }), r("tracked due", "review", { tracking: true }), r("tracked queued", "ready", { tracking: true }),
      r("tracked works", "in_progress", { tracking: true }), r("check", "review"), r("planning waits", "planning"), r("planning snoozed", "planning"),
      r("planning runs", "planning", { running: true }), r("queued", "ready"), r("idea", "backlog"), r("family", "planning", { familyWorks: true }),
      r("family tracked", "review", { familyWorks: true, tracking: true }), r("family check", "review", { familyWorks: true }),
    ],
  })).toEqual({
    "Beryl tracked": "Tracking", "Beryl tracked due": "Need me", "Beryl tracked queued": "Queued", "Beryl tracked works": "In Progress", "Beryl check": "Need me",
    "Beryl planning waits": "Need me", "Beryl planning snoozed": "Tracking", "Beryl planning runs": "Running", "Beryl queued": "Queued", "Beryl idea": "Backlog",
    "Beryl family": "In Progress", "Beryl family tracked": "In Progress", "Beryl family check": "In Progress",
  });
});

test("a ticket at a usage limit that goes on by itself is In Progress on every board, one that needs the user is Need me", async () => {
  const t = (id: string, more: object) => ({ id, title: `Onyx ${id}`, status: "review", order: 1, updatedAt: "2026-12-20", body: "", prUrl: null, outcome: "limit", ...more });
  const r = (id: string, more: object = {}) => ({ profile: "west", profileName: "West", id, title: `Onyx ${id}`, status: "review", running: false, updatedAt: "2026-12-20", body: "", summary: "", prUrl: null, ...more });
  const limit = { kind: "limit", label: "Limit hit", since: "2026-12-20" };
  expect(await places("onyx", {
    tickets: [t("here rests", { limit: { auto: true } }), t("here asks", { limit: { auto: false }, attention: limit })],
    inbox: [{ profile: "west", profileName: "", id: "there asks", title: "", attention: limit }],
    rows: [r("there rests", { restsAtLimit: true }), r("there asks"), r("there check")],
  })).toEqual({ "Onyx here rests": "In Progress", "Onyx here asks": "Need me", "Onyx there rests": "In Progress", "Onyx there asks": "Need me", "Onyx there check": "Need me" });
});

/** The bar on the west board's rows and a chat search that answers per limit; what was opened is noted. */
async function searched(o: { rows?: object[]; initial?: string; chats?: (limit: number) => object | null },
  run: (b: { host: HTMLElement; root: ReturnType<typeof createRoot>; opened: unknown[][]; asked: number[]; input: HTMLInputElement; options: () => HTMLElement[]; key: (k: string) => void; type: (v: string) => void }) => Promise<void>) {
  const original = globalThis.fetch;
  const asked: number[] = [];
  globalThis.fetch = (async (url: string) => {
    const params = new URL(url, location.href).searchParams;
    if (url.includes("chat-search")) {
      asked.push(Number(params.get("limit")));
      const answer = await o.chats?.(asked.at(-1)!) ?? (o.chats ? null : { hits: [], total: 0, indexing: false });
      return answer ? Response.json(answer) : Response.json({ error: "Unavailable" }, { status: 503 });
    }
    return Response.json(params.get("scope") === "open" ? (o.rows ?? []).map((r) => ({ profile: "west", profileName: "West", status: "done", running: false, updatedAt: "2026-12-20", body: "", summary: "", prUrl: null, ...r })) : []);
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const opened: unknown[][] = [];
  const noop = () => {};
  try {
    root.render(createElement(CommandBar, { profiles: [{ slug: "west", name: "Westside" }] as any, current: "east", tickets: [], needYou: new Map(), actions: [], ...(o.initial === undefined ? {} : { initial: o.initial }),
      onOpenTicket: (...a: unknown[]) => { opened.push(a); }, onOpenChat: (hit: { uuid: string }) => { opened.push(["chat", hit.uuid]); }, onSwitchBoard: noop, onClose: noop }));
    const input = await wait(() => host.querySelector("input"));
    await run({ host, root, opened, asked, input,
      options: () => [...host.querySelectorAll<HTMLElement>('[role="option"]')],
      key: (k) => input.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })),
      type: (v) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      } });
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
}
const settled = (host: HTMLElement) => wait(() => host.querySelector('[role="option"]') && !host.textContent!.includes("Searching"));

test("a task without a card says its own title, state and main ticket, and opens over that one; one row a feature", async () => {
  const main = (id: string) => ({ mainTicket: { id, title: `Shop ${id}` } });
  await searched({ initial: "mockup peridot", rows: [
    { id: "a", title: "Peridot: one merged mockup", ...main("m1") },
    { id: "b", title: "A mockup peridot", status: "review", ...main("m1") },
    { id: "c", title: "Peridot mockup", running: true, status: "in_progress", ...main("m2") },
    // The main ticket's own title matches better than its task's, or as well.
    { id: "m3", title: "Mockup peridot" }, { id: "d", title: "Peridot mockup again", ...main("m3") },
    { id: "m4", title: "Peridot and a mockup", updatedAt: "2026-12-01" }, { id: "e", title: "The peridot, a mockup", ...main("m4") },
  ] }, async ({ host, opened, options }) => {
    await settled(host);
    const rows = options().filter((o) => o.querySelector(".cmdbar-status"));
    const said = (r: HTMLElement) => `${r.querySelector(".cmdbar-title")!.textContent}: ${r.querySelector(".cmdbar-status")!.textContent}`;
    expect(rows.map(said).sort()).toEqual(["A mockup peridotTask of Shop m1: In review", "Mockup peridot: Done", "Peridot and a mockup: Done", "Peridot mockupTask of Shop m2: In Progress"]);
    const task = rows.find((r) => r.textContent!.includes("Shop m1"))!;
    expect(task.querySelector("mark")!.textContent).toBe("mockup peridot");
    task.click();
    rows.find((r) => r.textContent!.startsWith("Mockup"))!.click();
    expect(opened).toEqual([["west", "m1", "b"], ["west", "m3"]]);
  });
});

const hits = (n: number) => Array.from({ length: n }, (_, i) => ({ board: "west", ticketId: `t_${i}`, title: `Chat ${i}`, snippet: "x", uuid: `u${i}`, at: "", who: "you" }));

test("More messages loads up to 50 in place, with the first new one selected, then says to add a word", async () => {
  await searched({ initial: "jade", chats: (limit) => ({ hits: hits(limit), total: 70, indexing: false }) }, async ({ host, opened, asked, options, key, type }) => {
    await settled(host);
    expect(options().at(-1)!.textContent).toBe("More messages");
    expect(options()).toHaveLength(9);
    expect(host.textContent).not.toContain("Add a word");
    for (let i = 0; i < 8; i++) key("ArrowDown");
    await wait(() => options()[8].getAttribute("aria-selected") === "true");
    key("Enter");
    await wait(() => options().length === 50);
    expect(asked).toEqual([8, 50]);
    expect(host.querySelector('[aria-selected="true"]')!.textContent).toContain("Chat 8");
    expect(host.textContent).toContain("50 of 70 messages");
    expect(host.textContent).toContain("Add a word to narrow it down");
    key("Enter");
    expect(opened).toEqual([["chat", "u8"]]);
    // Other words start at 8 again.
    type("jade ring");
    await wait(() => options().length === 9);
  });
});

test("no More messages when all are listed, and a failed load keeps the first ones with a Retry", async () => {
  await searched({ initial: "onyx", chats: () => ({ hits: hits(8), total: 8, indexing: false }) }, async ({ host, options }) => {
    await settled(host);
    expect(options()).toHaveLength(8);
    expect(host.textContent).not.toContain("Add a word");
  });
  let down = true;
  await searched({ initial: "agate", chats: (limit) => (limit === 50 && down ? null : { hits: hits(Math.min(limit, 20)), total: 20, indexing: false }) }, async ({ host, options }) => {
    await settled(host);
    options().at(-1)!.click();
    const retry = await wait(() => host.querySelector<HTMLButtonElement>('button[aria-label="Retry searching older chat messages"]'));
    expect(options()).toHaveLength(9);
    down = false;
    retry.click();
    await wait(() => options().length === 20);
    expect(host.textContent).not.toContain("Add a word");
  });
});

test("a redraw leaves the list where it was scrolled; moving the selection brings its row into view", async () => {
  const original = Element.prototype.scrollIntoView;
  let scrolls = 0;
  await searched({ initial: "topaz", chats: () => ({ hits: hits(8), total: 8, indexing: false }) }, async ({ host, root, key }) => {
    await settled(host);
    // Chrome's answers with a promise, which an effect must not hand on to React.
    Element.prototype.scrollIntoView = (() => { scrolls++; return Promise.resolve(); }) as unknown as typeof original;
    try {
      const noop = () => {};
      root.render(createElement(CommandBar, { profiles: [], current: "east", tickets: [], needYou: new Map(), actions: [], onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
      await new Promise((r) => setTimeout(r, 30));
      expect(scrolls).toBe(0);
      key("ArrowDown");
      await wait(() => scrolls === 1);
      key("ArrowDown");
      await wait(() => scrolls === 2);
      expect(host.querySelectorAll('[role="option"]')).toHaveLength(8);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});

test("the words come back selected for 10 minutes after a result was opened, and only then", async () => {
  const rows = [{ id: "k", title: "Kunzite" }];
  const now = Date.now;
  /** Opens the bar, notes its words, then types and leaves by Enter (a result) or without one. */
  const visit = async (open: boolean, initial?: string) => {
    let words = "", selected = "";
    await searched({ rows, initial }, async ({ host, input, key, type }) => {
      words = input.value;
      selected = input.value.slice(input.selectionStart!, input.selectionEnd!);
      type("kunzite");
      await settled(host);
      if (open) key("Enter");
    });
    return [words, selected];
  };
  try {
    expect(await visit(false)).toEqual(["", ""]);
    expect(await visit(true)).toEqual(["", ""]);
    expect(await visit(false)).toEqual(["kunzite", "kunzite"]);
    expect(await visit(true)).toEqual(["", ""]);
    // Words that came along win.
    expect(await visit(true, "opal")).toEqual(["opal", ""]);
    Date.now = () => now() + 10 * 60_000 + 1;
    expect(await visit(false)).toEqual(["", ""]);
  } finally {
    Date.now = now;
  }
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

test("empty results have the command bar's own inset", async () => {
  const css = await Bun.file(new URL("./styles.css", import.meta.url)).text();
  expect(css.match(/\.cmdbar-list > \.picker-empty\s*\{[^}]+\}/)?.[0]).toContain("padding-inline: var(--sp-5)");
});

async function showResults(query: string, check: (host: HTMLElement) => void, indexing = false) {
  const original = globalThis.fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const noop = () => {};
  const body = "A long introduction with several spare words before cake";
  globalThis.fetch = (async (url: string) => {
    const scope = new URL(url, location.href).searchParams.get("scope");
    return Response.json(scope === "open" ? [] : scope === "done"
      ? [{ profile: "west", profileName: "West", title: "CB supply", id: "t_1", status: "done", body, summary: "" }]
      : { hits: [], total: 0, indexing });
  }) as typeof fetch;
  try {
    root.render(createElement(CommandBar, { initial: query, profiles: [{ slug: "east", name: "Corner bakery", path: "", baseBranch: "" }],
      current: "east", tickets: [], needYou: new Map(), actions: [{ id: "copy", label: "Copy bakery key", run: noop }],
      onOpenTicket: noop, onOpenChat: noop, onSwitchBoard: noop, onClose: noop }));
    await wait(() => host.textContent.includes("CB supply") && !host.textContent.includes("Searching"));
    check(host);
  } finally {
    root.unmount();
    host.remove();
    globalThis.fetch = original;
  }
}

test("scattered boards and actions yield to tickets, initials stay", async () => {
  for (const q of ["cake", "cb"]) await showResults(q, host => {
    for (const label of ["Corner bakery", "Copy bakery key"]) expect(host.textContent.includes(label)).toBe(q === "cb");
  });
});

test("pending search swaps the icon, announces progress without a visible line and waits for the last answer", async () => {
  let reply!: (answer: object) => void;
  await searched({ initial: "zqxv", chats: () => new Promise(resolve => { reply = resolve; }) }, async ({ host }) => {
    await wait(() => !!reply);
    const status = host.querySelector('.sr-only[role="status"]');
    expect(status?.textContent).toBe("Searching…");
    expect(host.querySelector(".cmdbar-input > .spinner[aria-hidden=true]")).toBeTruthy();
    expect(host.querySelector(".cmdbar-input svg")).toBeNull();
    expect(host.querySelector(".cmdbar-input + .sr-only + #cmdbar-list")).toBeTruthy();
    expect(host.textContent.split("Searching…")).toHaveLength(2);
    expect(host.querySelector(".cmdbar-list")!.textContent).toBe("");
    reply({ hits: [], total: 0, indexing: false });
    await wait(() => host.textContent.includes("Nothing matches"));
    expect(host.querySelector(".sr-only[role=status]") === status).toBe(true);
    expect(status?.textContent).toBe("");
    expect(host.querySelector(".cmdbar-input svg")).toBeTruthy();
  });
});

test("the failure stays after results during Retry until success or new words", async () => {
  let reply!: (answer: object) => void;
  let calls = 0;
  await searched({ initial: "quill", chats: () => ++calls === 2 ? new Promise(resolve => { reply = resolve; }) : null }, async ({ host, type }) => {
    const failure = "Couldn’t search chats.";
    await wait(() => host.textContent.includes(failure));
    const notes = host.querySelector(".cmdbar-list + [role=status]");
    expect(notes?.textContent).toContain(failure);
    const button = notes!.querySelector("button")!;
    button.click();
    await wait(() => !!reply);
    expect(host.textContent).toContain("Searching…");
    expect(notes!.querySelector("button") === button).toBe(true);
    expect(notes!.textContent).toContain(failure);
    reply({ hits: [], total: 0, indexing: false });
    await wait(() => host.textContent.includes("Nothing matches"));
    expect(notes!.textContent).toBe("");
    type("quills");
    await wait(() => host.textContent.includes(failure));
    type("q");
    await wait(() => !host.textContent.includes(failure));
  });
});

test("older chat progress follows results before the key hints", async () => {
  await showResults("supply", host => {
    expect(host.querySelector(".cmdbar-list + [role=status]")?.textContent).toBe("Still reading older chats…");
    const status = host.textContent.indexOf("Still reading older chats");
    expect(status).toBeGreaterThan(host.textContent.indexOf("CB supply"));
    expect(status).toBeLessThan(host.textContent.indexOf("↑"));
  }, true);
});

test("phone excerpts bring the marked letters into view", async () => {
  const wide = window.innerWidth;
  window.happyDOM.setInnerWidth(390);
  try {
    await showResults("cake", host => {
      const snippet = host.querySelector(".cmdbar-snippet")!;
      expect(snippet.querySelector("mark")?.textContent).toBe("cake");
      expect(snippet.textContent.indexOf("cake")).toBeLessThan(32);
    });
  } finally {
    window.happyDOM.setInnerWidth(wide);
  }
});

test("ArrowUp restores the first heading, pointing doesn't move the list", async () => {
  await searched({ initial: "opal", chats: () => ({ hits: hits(8), total: 8 }) }, async ({ host, key, options }) => {
    await settled(host);
    const list = host.querySelector<HTMLElement>(".cmdbar-list")!;
    key("ArrowDown");
    await wait(() => options()[1].getAttribute("aria-selected") === "true");
    list.scrollTop = 32;
    key("ArrowUp");
    await wait(() => options()[0].getAttribute("aria-selected") === "true");
    expect(list.scrollTop).toBe(0);
    list.scrollTop = 32;
    options()[2].dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    await wait(() => options()[2].getAttribute("aria-selected") === "true");
    expect(list.scrollTop).toBe(32);
  });
});

test("indexing repeats quietly after each reply, preserves selection, and stops on failure until Retry", async () => {
  const timer = globalThis.setTimeout;
  const repeats = new Set<() => void>();
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    if (ms !== 3000) return timer(fn, ms);
    repeats.add(fn);
    return timer(() => repeats.delete(fn), ms);
  }) as typeof setTimeout;
  const repeat = () => {
    expect(repeats.size).toBe(1);
    const fn = [...repeats][0];
    repeats.delete(fn);
    fn();
  };
  let n = 0;
  try {
    await searched({ initial: "citrine", chats: () => {
      n++;
      return n === 3 ? null : { hits: hits(n === 1 ? 2 : 3).reverse(), total: n === 1 ? 2 : 3, indexing: n < 5 };
    } }, async ({ host, opened, key, options }) => {
      await settled(host);
      key("ArrowDown");
      await wait(() => options()[1].getAttribute("aria-selected") === "true");
      const list = host.querySelector(".cmdbar-list")!;
      list.scrollTop = 44;
      repeat();
      await wait(() => options().length === 3);
      expect(list.scrollTop).toBe(44);
      key("Enter");
      expect(opened).toEqual([["chat", "u0"]]);
      repeat();
      await wait(() => host.textContent.includes("Couldn’t refresh chats"));
      expect(options()).toHaveLength(3);
      expect(repeats.size).toBe(0);
      host.querySelector<HTMLButtonElement>('[aria-label="Retry searching chats"]')!.click();
      await wait(() => host.textContent.includes("Searching…"));
      await settled(host);
      repeat();
      await wait(() => !host.textContent.includes("still reading"));
      expect(n).toBe(5);
      expect(repeats.size).toBe(0);
    });
  } finally { globalThis.setTimeout = timer; }
});

test("after More messages only the larger search repeats and stays quiet until its answer", async () => {
  let requests = 0;
  let reply!: (answer: object) => void;
  await searched({ initial: "garnet", chats: limit => ++requests <= 2
    ? { hits: hits(limit), total: 60, indexing: true }
    : new Promise<object>(resolve => { reply = resolve; }) }, async ({ host, asked, options, type }) => {
    await settled(host);
    options().at(-1)!.click();
    await wait(() => options().length === 50);
    await wait(() => asked.length >= 3, 5000);
    expect(asked).toEqual([8, 50, 50]);
    expect(host.querySelector(".spinner")).toBeNull();
    expect(host.textContent).not.toContain("Searching…");
    expect(options()).toHaveLength(50);
    reply({ hits: hits(3), total: 3, indexing: true });
    await wait(() => options().length === 3);
    expect(options()[2].getAttribute("aria-selected")).toBe("true");
    type("");
    await wait(() => !host.textContent.includes("still reading"));
  });
}, 10000);

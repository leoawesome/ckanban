import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SchedulesDialog } = await import("./SchedulesDialog");

const daily = "0 9 * * *";
const hourly = "0 * * * *";
const fields = { name: "Check", title: "Digest", body: "", mode: "auto", skipIfRunning: true,
  tags: [], quiet: false, teammate: null, provider: "claude", model: null, effort: null,
  partOf: null, browsers: null };
const existing = { ...fields, id: "morning", cron: daily, enabled: true,
  body: "Collect notes", quiet: true, tags: ["news"], skipIfRunning: false };

for (const edit of [false, true]) {
  for (const delayed of [false, true]) test(`${delayed ? "lock edits during save" : "only save the current preview"} on ${edit ? "edit" : "create"}`, async () => {
    const original = globalThis.fetch;
    const writes: [string, string, { cron: string }][] = [];
    let finish: (r: Response) => void;
    const previews: { expr: string; reply: (r: Response) => void }[] = [];
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      const url = new URL(path, location.href);
      if (url.pathname.endsWith("/schedules") && init.method === "GET") {
        return Response.json({ total: 1, offset: 0, rows: [existing], detail: existing, finished: 0 });
      }
      if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [
        { name: "a".repeat(32), handle: "pip", runsOn: { ai: "claude" }, isDefault: true },
      ] });
      if (url.pathname === "/api/cron/preview") {
        return new Promise<Response>(reply => previews.push({ expr: url.searchParams.get("expr")!, reply }));
      }
      if (init?.method && init.method !== "GET") {
        writes.push([init.method, url.pathname, JSON.parse(String(init.body))]);
        if (delayed) return new Promise<Response>(resolve => { finish = resolve; });
        return writes.length === 1 ? Response.json({ error: "Save failed" }, { status: 500 }) : Response.json({});
      }
      throw new Error("Offline");
    }) as typeof fetch;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = (slug: string) => act(async () => root.render(createElement(SchedulesDialog, {
      profile: { slug, name: slug } as any, tickets: [], scheduleTick: 0, jobTick: 0,
      jobFilter: null, onJobFilter() {}, onOpenTicket() {},
    })));
    const click = (label: string) => act(async () => {
      Array.from(document.querySelectorAll("button")).find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label)!.click();
    });
    const type = (selector: string, value: string) => act(async () => {
      const input = document.querySelector(selector)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = (twice = false) => act(async () => {
      const send = () =>
        document.querySelector("form.mcp-add")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      send();
      if (twice) send();
    });
    const save = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const debounce = () => act(async () => { await Bun.sleep(240); });
    const reply = (index: number, expr: string, summary: string | null) => act(async () => {
      expect(previews[index].expr).toBe(expr);
      previews[index].reply(summary === null ? new Response(null, { status: 503 })
        : Response.json({ valid: !!summary, summary, next: [], error: summary ? null : "Bad timing" }));
    });
    const openFilledForm = async () => {
      await click(edit ? "Edit" : "New schedule");
      if (!edit) {
        await type('[placeholder="Monday order list"]', "Check");
        await type('[placeholder="Order list {date}"]', "Digest");
      }
    };
    try {
      await render("fern");
      await openFilledForm();
      await debounce();
      await reply(0, daily, "Daily at nine");
      expect(save().disabled).toBe(false);
      if (delayed) {
        const timing = () => document.querySelector<HTMLElement>('.sched-presets [aria-checked="true"]')!;
        await submit(true);
        await click("Hourly");
        await debounce();
        if (previews.length > 1) await reply(1, hourly, "Every hour");
        const displayed = timing().textContent;
        await act(async () => finish(Response.json({})));
        expect(document.querySelector("form.mcp-add")).toBeNull();
        expect(writes.map(w => w[2].cron)).toEqual([daily]);
        expect(displayed).toBe("Every day");

        await openFilledForm();
        await debounce();
        await reply(1, daily, "Daily at nine");
        await submit();
        expect(timing().closest("fieldset[disabled][inert]")).toBeTruthy();
        expect(save().textContent).toContain("Saving");
        await submit();
        await act(async () => finish(Response.json({ error: "Save failed" }, { status: 500 })));
        expect(timing().closest("fieldset[disabled]")).toBeNull();
        expect(timing().textContent).toBe("Every day");
        expect(document.body.textContent).toContain("Save failed");
        await click("Hourly");
        await submit();
        expect(writes).toHaveLength(2);
        await debounce();
        await reply(2, hourly, "Every hour");
        await submit();
        await click("Close");
        await click(edit ? "New schedule" : "Edit");
        await act(async () => finish(Response.json({})));
        expect(timing().textContent).toBe("Every day");
        expect(writes.map(w => w[2].cron)).toEqual([daily, daily, hourly]);
        expect(writes[2]).toEqual([writes[0][0], writes[0][1], { ...writes[0][2], cron: hourly }]);
        return;
      }
      await click("Hourly");
      expect(document.body.textContent).not.toContain("Daily at nine");
      expect(save().disabled).toBe(true);
      await submit();
      await debounce();
      await reply(1, hourly, null);
      await submit();
      expect(writes).toHaveLength(0);
      await click("Retry");
      await debounce();
      await click("Every day");
      await click("Hourly");
      await click("Custom");
      const timing = '[aria-label="Timing line"]';
      await type(timing, " ");
      await submit();
      await type(timing, "bad");
      await debounce();
      await reply(3, "bad", "");
      await submit();
      expect(document.body.textContent).toContain("Bad timing");
      await type(timing, "  " + hourly + " ");
      expect(document.body.textContent).not.toContain("Bad timing");
      await debounce();
      await reply(4, hourly, "Every hour");
      await reply(2, hourly, null);
      expect(document.body.textContent).toContain("Every hour");
      expect(writes).toHaveLength(0);
      await submit(true);
      expect(writes).toHaveLength(1);
      expect(document.body.textContent).toContain("Save failed");
      await submit();
      const { id, enabled, provider, model, effort, teammate, ...other } = existing;
      const expected = [edit ? "PATCH" : "POST", "/api/profiles/fern/schedules" + (edit ? "/morning" : ""),
        { ...(edit ? other : { ...fields, teammate: "a".repeat(32), provider: null }), cron: hourly }];
      expect(writes).toEqual([expected, expected]);
      await click(edit ? "Edit" : "New schedule");
      await debounce();
      await render("pine");
      await reply(5, daily, "Fern only");
      expect(document.body.textContent).not.toContain("Fern only");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = original;
    }
  });
}

test("created tickets page through older runs and open the selected ticket", async () => {
  const { RoutineDetail } = await import("./RoutinePage");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const requests: URLSearchParams[] = [];
  let opened = "";
  globalThis.fetch = (async (path: string) => {
    const query = new URL(path, location.href).searchParams;
    requests.push(query);
    const offset = Number(query.get("offset"));
    return Response.json({ total: 21, tickets: Array.from({ length: offset ? 1 : 20 }, (_, i) => ({
      id: String(i + offset), title: "Run " + (i + offset), status: "done", createdAt: "2026-12-01",
      outcome: i ? "done" : "blocked", running: false, result: i ? null : "Nothing posted: <b>signed out</b>",
    })) });
  }) as typeof fetch;
  try {
    await act(async () => root.render(createElement(RoutineDetail, {
      slug: "pine", kind: "loop", id: "watch", name: "Watcher", status: "On", subtitle: "", actions: null,
      last: "", next: "", setup: null, history: null, refresh: 1, onOpenTicket: id => { opened = id; },
    })));
    const rows = host.querySelectorAll(".routine-link");
    expect(rows).toHaveLength(20);
    expect(rows[0].querySelector(".routine-end")?.textContent).toBe("Blocked, now Done");
    // An AI's words stay text.
    expect(rows[0].querySelector(".routine-result")?.textContent).toBe("Nothing posted: <b>signed out</b>");
    expect(rows[0].querySelector("b")).toBeNull();
    expect(rows[1].querySelector(".routine-end")?.textContent).toBe("Done");
    expect(rows[1].querySelector(".routine-result")).toBeNull();
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Next")!.click());
    expect(requests[1].get("offset")).toBe("20");
    expect(requests[1].get("kind")).toBe("loop");
    expect(requests[1].get("id")).toBe("watch");
    expect(host.querySelectorAll(".routine-link")).toHaveLength(1);
    host.querySelector<HTMLButtonElement>(".routine-link")!.click();
    expect(opened).toBe("20");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("a schedule whose newest runs made no ticket points to its History", async () => {
  const { RoutineDetail } = await import("./RoutinePage");
  const original = globalThis.fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const line = "Newer checks made no ticket. See History.";
  const ticket = { id: "t_1", title: "Digest", status: "done", outcome: "done", running: false, result: null };
  /** What stands under "Created tickets": the line, the empty text, both or neither. */
  const shown = async (kind: "schedule" | "loop", lastFiredAt: string | null | undefined, created: string[], total = created.length) => {
    globalThis.fetch = (async () => Response.json({ total, tickets: created.map(createdAt => ({ ...ticket, id: createdAt, createdAt })) })) as unknown as typeof fetch;
    const root = createRoot(host);
    await act(async () => root.render(createElement(RoutineDetail, { slug: "pine", kind, id: "s", name: "Digest", status: "On", subtitle: "", actions: null,
      last: "", next: "", lastFiredAt, setup: null, history: "The runs", refresh: 1, onOpenTicket() {} })));
    const text = host.textContent!;
    return { root, seen: [text.includes(line), text.includes("No tickets created yet.")] };
  };
  const cases: [Parameters<typeof shown>, boolean[]][] = [
    // Only quiet checks so far; never run; an automation never gets the line.
    [["schedule", "2026-12-24T09:00:00.000Z", []], [true, false]],
    [["schedule", null, []], [false, true]],
    [["loop", undefined, []], [false, true]],
    // A quiet check after the newest ticket.
    [["schedule", "2026-12-24T09:00:00.000Z", ["2026-12-23T09:00:00.100Z", "2026-12-22T09:00:00.100Z"]], [true, false]],
    // The newest run made the newest ticket: its time is the run's, a moment apart either way.
    [["schedule", "2026-12-24T09:00:00.000Z", ["2026-12-24T09:00:00.400Z"]], [false, false]],
    [["schedule", "2026-12-24T09:00:05.000Z", ["2026-12-24T09:00:00.000Z"]], [false, false]],
  ];
  try {
    for (const [args, want] of cases) {
      const { root, seen } = await shown(...args);
      expect([args, seen]).toEqual([args, want]);
      await act(async () => root.unmount());
    }
    const { root } = await shown("schedule", "2026-12-24T09:00:00.000Z", ["2026-12-20T09:00:00.000Z"], 21);
    const button = (label: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!;
    // An older page's first ticket isn't the newest one, so nothing is said there.
    await act(async () => button("Next").click());
    expect(host.textContent).not.toContain(line);
    await act(async () => button("Previous").click());
    await act(async () => button("See History").click());
    expect(host.textContent).toContain("The runs");
    expect(document.activeElement).toBe(button("History"));
    expect(button("History").getAttribute("aria-pressed")).toBe("true");
    await act(async () => root.unmount());
  } finally {
    host.remove();
    globalThis.fetch = original;
  }
});

test("an open item's name is on the page on a computer, and only in the bar on a phone", async () => {
  const { RoutineDetail, RoutinePage } = await import("./RoutinePage");
  const { PHONE_QUERY } = await import("../../hooks/usePhone");
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ total: 0, tickets: [] })) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const seen: [boolean, (string | null | undefined)[]][] = [];
  try {
    for (const width of [1280, 390]) {
      (window as any).happyDOM.setViewport({ width });
      const phone = window.matchMedia(PHONE_QUERY).matches;
      const root = createRoot(host);
      const detail = createElement(RoutineDetail, { slug: "pine", board: { slug: "pine", name: "Pine" }, kind: "schedule", id: "s", name: "Digest", status: "Active", on: true,
        subtitle: "Daily at 09:00", actions: null, last: "", next: "", setup: null, history: null, refresh: 1, onOpenTicket() {} });
      await act(async () => root.render(createElement(RoutinePage, { title: "Schedules", item: "Digest", action: null, list: null, back: phone ? () => {} : undefined, children: detail })));
      const h2 = host.querySelector(".routine-inner h2")!;
      seen.push([phone, [host.querySelector(".routine-item-name")?.textContent, h2.textContent, h2.className, host.querySelector(".routine-pill")?.parentElement?.className]]);
      await act(async () => root.unmount());
    }
  } finally {
    (window as any).happyDOM.setViewport({ width: 1024 });
    host.remove();
    globalThis.fetch = original;
  }
  expect(seen).toEqual([
    [false, [undefined, "Digest", "", "routine-line"]],
    [true, ["Digest", "Digest", "sr-only", "muted routine-sub"]],
  ]);
});

test("Setup shows the instructions formatted, keeps placeholders as typed, and repeats neither name nor state", async () => {
  const { TicketLinkContext } = await import("../../lib/ticketLinkContext");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const id = "t_20261220_ab12";
  // Prose first: happy-dom loses the tag of a heading that comes first (a real browser keeps it).
  const body = `Hello\n\n## Steps\n\n1. Read **every** note of {date}\n2. Look at ${id}\n\nSay "scheduled <time>, job <id>".\n\n<b>Not bold</b>\nnext line\n\n\`post/<N>\``;
  const morning = { ...existing, teammate: "a".repeat(32), body, title: "Digest {date}", nextRunAt: "2030-01-01T09:00:00.000Z", summary: "Daily at 09:00" };
  let opened = "";
  const hit = new Map([[id, { board: "fern", boardName: "Fern", title: "Order flour", status: "done" }]]);
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname.endsWith("/schedules")) return Response.json({ total: 1, offset: 0, rows: [morning], detail: morning, finished: 0 });
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [{ name: "a".repeat(32), handle: "pip", runsOn: { ai: "claude" }, isDefault: true }] });
    throw new Error("Offline");
  }) as typeof fetch;
  try {
    await act(async () => root.render(createElement(TicketLinkContext.Provider, {
      value: { board: "fern", known: () => hit, find: async () => hit, open: (ticket: string) => { opened = ticket; } } as any,
    }, createElement(SchedulesDialog, { profile: { slug: "fern", name: "fern" } as any, tickets: [], scheduleTick: 0, jobTick: 0,
      jobFilter: null, onJobFilter() {}, onOpenTicket() {} }))));
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Setup")!.click());
    const page = host.querySelector(".routine-content")!;
    const md = page.querySelector(".md")!;
    expect(md.querySelector("h2")!.textContent).toBe("Steps");
    expect(md.querySelector("li strong")!.textContent).toBe("every");
    expect(md.textContent).not.toContain("**");
    expect(md.textContent).toContain("note of {date}");
    expect(md.textContent).toContain('Say "scheduled <time>, job <id>".');
    expect(md.textContent).toContain("<b>Not bold</b>");
    expect(md.querySelector("b")).toBeNull();
    expect(md.querySelector("p > code")!.textContent).toBe("post/<N>");
    await act(async () => md.querySelector<HTMLAnchorElement>("a.tk-link")!.click());
    expect(opened).toBe(id);
    // The page's top has the name and when it runs; the tag and who runs it stay here.
    expect(page.textContent!.split("Check").length - 1).toBe(1);
    expect(page.textContent).not.toContain("Next run ");
    expect(page.querySelector(".mcp-name")!.textContent).toContain("news");
    expect(page.querySelector(".sched-who")!.textContent).toContain("pip");
    expect(page.querySelector("h3")!.textContent).toBe("Digest {date}");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("job paging focuses the new range in both directions", async () => {
  const { Pager } = await import("./RoutinePage");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  function move(offset: number) {
    root.render(createElement(Pager, { label: "Upcoming jobs", move,
      page: { offset, total: 25, rows: Array(offset ? 5 : 20) } }));
  }
  try {
    await act(async () => move(0));
    for (const [index, range] of [[1, "21 to 25 of 25"], [0, "1 to 20 of 25"]] as const) {
      const button = host.querySelectorAll("button")[index];
      button.focus();
      await act(async () => button.click());
      expect(document.activeElement?.textContent).toBe(range);
      expect(document.activeElement?.getAttribute("aria-live")).toBe("polite");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

for (const count of [1, 2]) test(`deleting ${count} finished schedules uses matching copy`, async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  const rows = Array.from({ length: count }, (_, i) => ({ ...existing, id: String(i), cron: "0 9 1 1 *",
    lastFiredAt: new Date().toISOString(), nextRunAt: null }));
  globalThis.fetch = (async () => Response.json({ total: count, offset: 0, rows, finished: count, batch: "batch" })) as typeof fetch;
  try {
    await act(async () => root.render(createElement(SchedulesDialog, {
      profile: { slug: "fern", name: "Fern" } as any, tickets: [], scheduleTick: 0, jobTick: 0,
      jobFilter: null, onJobFilter() {}, onOpenTicket() {},
    })));
    const start = host.querySelector<HTMLButtonElement>(".routine-list .danger")!;
    expect(start.textContent).toBe(count === 1 ? "Delete finished schedule" : "Delete all 2 finished schedules");
    await act(async () => start.click());
    expect(document.querySelector(".confirm-actions button:last-child")?.textContent).toBe(count === 1 ? "Delete" : "Delete all 2");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = original;
    host.remove();
  }
});

for (const remaining of [0, 20]) test(`deleting the last schedule on a page returns focus and announces ${remaining} left`, async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const original = globalThis.fetch;
  let deleted = false;
  const rows = Array.from({ length: remaining }, (_, i) => ({ ...existing, id: String(i) }));
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (!path.includes("/schedules")) return Response.json({ total: 0, tickets: [] });
    if (init.method === "DELETE") deleted = true;
    const last = !deleted && (!remaining || new URL(path, location.href).searchParams.get("offset") === "20");
    return Response.json({ total: remaining + Number(!deleted), offset: last ? remaining : 0,
      rows: last ? [existing] : rows, detail: last ? existing : rows[0], finished: 0 });
  }) as typeof fetch;
  try {
    const render = (scheduleTick: number) => act(async () => root.render(createElement(SchedulesDialog, {
      profile: { slug: "fern", name: "Fern" } as any, tickets: [], scheduleTick, jobTick: 0,
      jobFilter: null, onJobFilter() {}, onOpenTicket() {},
    })));
    const click = async (selector: string) => {
      const button = host.querySelector<HTMLButtonElement>(selector)!;
      button.focus();
      await act(async () => button.click());
    };
    await render(0);
    if (remaining) await click(".routine-list .routine-pager button:last-child");
    await click(".routine-actions .danger");
    await click(".confirm-actions .danger");
    await render(1);
    expect(deleted).toBe(true);
    expect(document.activeElement?.id).toBe("schedule-Recurring");
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      remaining ? "Deleted Check. Showing 1 to 20 of 20" : "Deleted Check. No recurring schedules");
    const next = host.querySelector<HTMLButtonElement>(".routine-list button")!;
    next.focus();
    await render(2);
    expect(document.activeElement).toBe(next);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = original;
    host.remove();
  }
});

test("a schedule paused by the nightly run says Dreaming, in its line and its history", async () => {
  const original = globalThis.fetch;
  const at = "2026-12-20T21:45:00.000Z";
  const by = { ticketId: "dreaming" };
  const row = { ...existing, enabled: false, pausedAt: at, pausedBy: { ...by, title: null } };
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, location.href);
    if (url.pathname.endsWith("/history")) return Response.json([{ at, kind: "edited", action: "paused", fields: [], by, ticket: null }, { at, kind: "edited", action: "updated", fields: ["body"], by: { ticketId: "t_20261201_gone" }, ticket: null }]);
    if (url.pathname.endsWith("/schedules")) return Response.json({ total: 1, offset: 0, rows: [row], detail: row, finished: 0 });
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [] });
    return Response.json([]);
  }) as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SchedulesDialog, {
      profile: { slug: "one", name: "one" } as any, tickets: [], scheduleTick: 0, jobTick: 0,
      jobFilter: null, onJobFilter() {}, onOpenTicket() {},
    })));
    await act(async () => {});
    expect(host.textContent).toContain("by Dreaming");
    expect(host.textContent).not.toContain("a teammate in a ticket that was deleted");
    const open = [...host.querySelectorAll("button")].find((b) => /history/i.test(`${b.textContent} ${b.getAttribute("aria-label")}`))!;
    await act(async () => open.click());
    await act(async () => {});
    const lines = [...document.querySelectorAll(".sched-entry")].map((e) => e.textContent);
    expect(lines[0]).toEndWith("byDreaming");
    expect(lines[1]).toContain("t_20261201_gone (deleted)");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

/** The form over one saved schedule (none: New), with what it sends. */
async function openForm(cron: string | null, run: (t: {
  sent: () => any; click: (label: string) => Promise<void>; type: (selector: string, value: string) => Promise<void>; save: () => Promise<void>;
  shown: () => { choice?: string | null; time?: string; day?: string | null; code?: string }; saveButton: () => HTMLButtonElement; text: () => string;
}) => Promise<void>) {
  const original = globalThis.fetch;
  const row = cron && { ...existing, cron };
  let body: any;
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const url = new URL(path, location.href);
    if (init?.method && init.method !== "GET") { body = JSON.parse(String(init.body)); return Response.json({}); }
    if (url.pathname.endsWith("/schedules")) return Response.json({ total: row ? 1 : 0, offset: 0, rows: row ? [row] : [], detail: row, finished: 0 });
    if (url.pathname.endsWith("/teammates")) return Response.json({ teammates: [{ name: "a".repeat(32), handle: "pip", runsOn: { ai: "claude" }, isDefault: true }] });
    if (url.pathname === "/api/cron/preview") return Response.json({ valid: true, summary: `Read ${url.searchParams.get("expr")}`, next: [], error: null });
    throw new Error("Offline");
  }) as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const one = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
  const checked = () => act(async () => { await Bun.sleep(240); });
  const click = (label: string) => act(async () => {
    [...document.querySelectorAll<HTMLElement>("button, [role=option]")].find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label)!.click();
  });
  try {
    await act(async () => root.render(createElement(SchedulesDialog, { profile: { slug: "fern", name: "fern" } as any, tickets: [], scheduleTick: 0, jobTick: 0,
      jobFilter: null, onJobFilter() {}, onOpenTicket() {} })));
    await click(cron ? "Edit" : "New schedule");
    await checked();
    await run({
      sent: () => body, click, text: () => document.body.textContent!, saveButton: () => one<HTMLButtonElement>('button[type="submit"]')!,
      type: (selector, value) => act(async () => {
        const input = one<HTMLInputElement>(selector)!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }),
      save: async () => { await checked(); await act(async () => one("form.mcp-add")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))); },
      shown: () => ({ choice: one('.sched-presets [aria-checked="true"]')?.textContent, time: one<HTMLInputElement>('input[type="time"]')?.value,
        day: one('[aria-label="Day"]')?.textContent, code: one<HTMLInputElement>('[aria-label="Timing line"]')?.value }),
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
}

test("a new schedule opens on Every day at 09:00, and Weekdays at 08:00 needs no code", () => openForm(null, async (t) => {
  expect(t.shown()).toEqual({ choice: "Every day", time: "09:00", day: undefined, code: undefined });
  await t.type('[placeholder="Monday order list"]', "Orders");
  await t.type('[placeholder="Order list {date}"]', "Orders");
  await t.click("Weekdays");
  await t.type('input[type="time"]', "08:00");
  await t.save();
  expect(t.sent().cron).toBe("0 8 * * 1-5");
}));

test("a saved time opens in its field; another choice keeps it, and Custom shows its code", () => openForm("30 7 * * 1-5", async (t) => {
  expect(t.shown()).toEqual({ choice: "Weekdays", time: "07:30", day: undefined, code: undefined });
  await t.click("Weekly");
  expect(t.shown()).toMatchObject({ choice: "Weekly", time: "07:30" });
  expect(t.shown().day).toContain("Monday");
  await t.click("Custom");
  expect(t.shown()).toEqual({ choice: "Custom", time: undefined, day: undefined, code: "30 7 * * 1" });
  // Typing a code a choice stands for leaves the field where it is.
  await t.type('[aria-label="Timing line"]', "20 6 * * *");
  expect(t.shown().choice).toBe("Custom");
  await t.click("Every day");
  expect(t.shown()).toMatchObject({ choice: "Every day", time: "06:20" });
}));

for (const cron of ["0 10,14,18 * * *", "05 08 * * 7", "0 9 * * 1-5"]) test(`saving without touching the time sends ${cron} as it was`, () => openForm(cron, async (t) => {
  if (cron.includes(",")) expect(t.shown()).toMatchObject({ choice: "Custom", code: cron });
  await t.type('[placeholder="Monday order list"]', "Another name");
  await t.save();
  expect(t.sent()).toMatchObject({ name: "Another name", cron });
}));

test("an emptied time can't be saved, and says so", () => openForm("0 9 * * *", async (t) => {
  await t.type('input[type="time"]', "");
  expect(t.saveButton().disabled).toBe(true);
  expect(t.text()).toContain("Choose a time to save.");
  // The line under it doesn't go on naming the old time.
  expect(t.text()).not.toContain("Read 0 9 * * *");
  await t.save();
  expect(t.sent()).toBeUndefined();
  await t.type('input[type="time"]', "10:15");
  await t.save();
  expect(t.sent().cron).toBe("15 10 * * *");
}));

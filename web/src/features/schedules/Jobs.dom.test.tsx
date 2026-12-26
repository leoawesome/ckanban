import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test, setSystemTime } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { JobRow, UpcomingJobs } = await import("./Jobs");

const kl = "Asia/Kuala_Lumpur";
const ny = "America/New_York";
const future = "2099-01-01T01:00:23.456Z";
const suggestion = "2030-11-03T06:30:00.000Z";
for (const [name, tz, originalAt, edit, offset, expected] of [
  ["unchanged", kl, future, "", "+08:00", ""],
  ["edited", kl, future, "2099-01-01T10:30", "+08:00", "2099-01-01T02:30:00.000Z"],
  ["overdue in repeated minute", ny, "2030-11-03T05:30:00.000Z", "", "-05:00", suggestion],
  ["overdue yesterday", ny, "2030-11-02T05:30:00.000Z", "", "-05:00", suggestion],
  ["first occurrence", ny, "2030-11-03T05:31:23.456Z", "", "-04:00", ""],
  ["second occurrence", ny, "2030-11-03T06:31:23.456Z", "", "-05:00", ""],
  ["new repeated time", ny, future, "2030-11-03T01:45", "-04:00", "2030-11-03T05:45:00.000Z"],
  ["external change", kl, future, "2099-01-01T10:30", "+08:00", ""],
] as const) {
  test(`Change time: ${name}`, async () => {
    const zone = process.env.TZ;
    process.env.TZ = tz;
    setSystemTime(new Date("2030-11-03T05:30:30Z"));
    const original = globalThis.fetch;
    const writes: unknown[] = [];
    globalThis.fetch = (async (_: unknown, init: RequestInit) => {
      writes.push([init.method, JSON.parse(String(init.body))]);
      return Response.json({});
    }) as typeof fetch;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const render = async (at: string) => {
      const job = { id: "demo", name: "Morning", at, state: "scheduled",
        action: { kind: "ticket", title: "Demo" } } as import("../../lib/api").Job;
      await act(async () => root.render(createElement(JobRow, { slug: "qa", job, tickets: [], onOpenTicket() {}, onCancel() {} })));
    };
    const click = (label: string) => act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === label)!.click());
    const submit = () => act(async () => {
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    try {
      await render(originalAt);
      await click("Change time");
      const input = host.querySelector("input")!;
      if (tz === kl) expect(input.value).toBe("2099-01-01T09:00");
      if (expected === suggestion) expect(input.value).toBe("2030-11-03T01:30");
      if (edit) await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, edit);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      if (name === "external change") {
        await render("2099-01-01T04:00:00.000Z");
        expect(host.querySelector("input")!.value).toBe(edit);
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed");
        expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
        await submit();
        expect(writes).toEqual([]);
        await click("Use latest time");
        expect(host.querySelector("input")!.value).toBe("2099-01-01T12:00");
      }
      const label = host.querySelector("label")!.textContent;
      await submit();
      expect(writes).toEqual(expected ? [["PATCH", { at: expected }]] : []);
      expect(label).toContain("UTC" + offset);
      expect(host.querySelector("form")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      globalThis.fetch = original;
      setSystemTime();
      if (zone) process.env.TZ = zone;
      else delete process.env.TZ;
    }
  });
}

test("Cancel job asks first; an answer from the board stays in the window", async () => {
  const original = globalThis.fetch;
  const sent: string[] = [];
  let late = true;
  let rows: unknown[] = [{ id: "demo", name: "Morning post", at: future, state: "scheduled", action: { kind: "ticket", title: "Demo" }, board: "qa" }];
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    if (init.method && init.method !== "GET") {
      sent.push(init.method);
      return late ? Response.json({ error: "It already started." }, { status: 409 }) : Response.json({});
    }
    return Response.json({ rows, total: rows.length, finished: 0, offset: 0 });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (tick: number) => act(async () => root.render(createElement(UpcomingJobs, { slug: "qa", boards: [{ slug: "qa", name: "QA" }], tick, tickets: [], filter: null,
    onFilter() {}, onOpenTicket() {} })));
  const button = (label: string) => [...document.querySelectorAll("button")].filter((b) => b.textContent!.replace(/Esc$/, "") === label).at(-1)!;
  const click = (label: string) => act(async () => button(label).click());
  const box = () => document.querySelector('[role="alertdialog"]');
  try {
    await render(0);
    await click("Cancel job");
    expect(sent).toEqual([]);
    expect(box()!.textContent).toContain("Cancel Morning post?");
    expect(box()!.textContent).toContain("It won't run. You can't bring it back.");
    await click("Keep it");
    expect(box()).toBeNull();
    expect(sent).toEqual([]);
    await click("Cancel job");
    // It started meanwhile, and left the list while the window was open.
    rows = [];
    await render(1);
    await click("Cancel job");
    expect(box()!.textContent).toContain("It already started.");
    late = false;
    await click("Cancel job");
    expect(box()).toBeNull();
    expect(sent).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("a reminder's row: its words once, time, chat, and Cancel reminder", async () => {
  const original = globalThis.fetch;
  const base = { name: "Call the printer", action: { kind: "reminder", text: "Call the printer" }, chat: { bot: "aa", name: "Pip" }, sourceTicketId: null, result: null, board: "qa" };
  const rows = [{ ...base, id: "r1", at: future, state: "scheduled", firedAt: null }];
  const over = [{ ...base, id: "r2", at: "2026-10-20T14:00:00.000Z", state: "done", firedAt: "2026-10-20T14:00:10.000Z" }];
  const sent: string[] = [];
  globalThis.fetch = (async (path: string, init: RequestInit = {}) => {
    if (init.method && init.method !== "GET") { sent.push(path); return Response.json({}); }
    const l = path.includes("finished=1") ? over : rows;
    return Response.json({ rows: l, total: 1, finished: 1, offset: 0 });
  }) as unknown as typeof fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const click = (label: string) => act(async () => [...document.querySelectorAll("button")].filter((b) => b.textContent!.replace(/Esc$/, "") === label).at(-1)!.click());
  try {
    await act(async () => root.render(createElement(UpcomingJobs, { slug: "qa", boards: [{ slug: "qa", name: "QA" }], tick: 0, tickets: [], filter: null, onFilter() {}, onOpenTicket() {} })));
    expect(host.querySelector(".job-does")!.textContent).toBe("Reminds you in the chat with Pip");
    expect(host.textContent!.split("Call the printer")).toHaveLength(2);
    expect(host.textContent).not.toContain("Scheduled by you");
    expect([...host.querySelectorAll(".job-actions button")].map((b) => b.textContent)).toEqual(["Change time", "Cancel reminder"]);
    await click("Cancel reminder");
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain('Cancel the reminder "Call the printer"?');
    expect(document.querySelector('[role="alertdialog"]')!.textContent).toContain("You won't be reminded. You can't bring it back.");
    await click("Cancel reminder");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("/jobs/r1/cancel");
    await click("Show finished (1, last 7 days)");
    const done = [...host.querySelectorAll(".job-item")].at(-1)!;
    expect(done.querySelector(".badge")!.textContent!.trim()).toBe("Told");
    expect(done.querySelector(".sched-when")!.textContent).toStartWith("Told ");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

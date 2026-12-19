import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/#/east" });
window.happyDOM.setInnerWidth(390);
afterAll(() => GlobalRegistrator.unregister());
Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
import type { Profile } from "../lib/api";
const { useRef } = await import("react");
const { useBoardData } = await import("./useBoardData");
const { SchedulesDialog } = await import("../features/schedules/SchedulesDialog");

test("schedule reads retry independently and ignore superseded board visits", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  const replies: ((rows?: unknown[]) => void)[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url.endsWith("?summary=1")) return Response.json({ total: 0 });
    if (!/\/(jobs|schedules)\?/.test(url)) return new Promise(() => {});
    calls.push(`${init.method} ${url}`);
    return new Promise<Response>(resolve => replies.push(rows =>
      resolve(rows ? Response.json({ rows, total: rows.length, offset: 0, finished: 0 }) : new Response("", { status: 503 }))));
  }) as unknown as typeof fetch;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const noop = () => {};
  let reconnect = noop;
  function Board({ slug }: { slug: string }) {
    const slugRef = useRef(slug);
    slugRef.current = slug;
    const data = useBoardData({ setLoadedSlug: noop, setTickets: noop, slugRef, tickets: [] });
    reconnect = () => { data.loadJobs(slug); data.loadSchedules(slug); };

    return createElement(SchedulesDialog, { profile: { slug, name: slug } as Profile,
      key: slug, jobTick: data.jobTick, scheduleTick: data.scheduleTick,
      tickets: [], jobFilter: "source", onJobFilter: noop, onOpenTicket: noop, onClose: noop });
  }
  const visit = (slug: string) => root.render(createElement(Board, { slug }));
  const retry = (name: string) => document.querySelector<HTMLButtonElement>(`[aria-label="Retry ${name}"]`);
  const content = () => document.body.textContent ?? "";
  const wait = async (ready: () => unknown) => {
    for (let i = 0; i < 80 && !ready(); i++) await Bun.sleep(10);
    if (!ready()) throw Error(content().slice(0, 500));
  };
  try {
    visit("east");
    await wait(() => replies.length === 2);
    expect(content()).not.toContain("Nothing scheduled");
    replies[0]();
    replies[1]();
    await wait(() => retry("Upcoming"));
    expect(retry("Recurring")).toBeNull();
    // Widen to show both panes together and retry each without leaving the job draft.
    window.happyDOM.setInnerWidth(1280);
    visit("east");
    await wait(() => retry("Upcoming") && retry("Recurring"));
    calls.length = 0;
    retry("Upcoming")!.click();
    retry("Upcoming")!.click();
    expect(calls).toEqual(["GET /api/profiles/east/jobs?finishedDays=7&offset=0&ticketId=source"]);
    replies[2]([]);
    await wait(() => content().includes("Nothing scheduled"));
    retry("Recurring")!.click();
    expect(calls.slice(1)).toEqual(["GET /api/profiles/east/schedules?offset=0&listOnly=1"]);
    replies[3]([]);
    await wait(() => content().includes("No recurring schedules"));
    reconnect();
    await wait(() => replies.length === 6);
    replies[4]();
    replies[5]([]);
    await wait(() => content().includes("out of date"));
    expect(content()).toContain("Nothing scheduled");
    expect(retry("Recurring")).toBeNull();
    reconnect();
    await wait(() => replies.length === 8);
    visit("west");
    await wait(() => replies.length === 10);
    expect(content()).not.toContain("Nothing scheduled");
    visit("east");
    await wait(() => replies.length === 12);
    reconnect();
    await wait(() => replies.length === 14);
    replies[12]([]);
    replies[13]([]);
    await wait(() => content().includes("No recurring schedules"));
    for (const reply of replies.slice(6, 12)) reply();
    await Bun.sleep(20);
    expect(document.querySelector(".load-banner")).toBeNull();
    expect(content()).toContain("Nothing scheduled");

    const jobs = [{ id: "j1", name: "Digest", state: "scheduled", at: "2030-01-01T12:00:00Z",
      action: { kind: "command", command: "demo" } }];
    reconnect();
    await wait(() => replies.length === 16);
    replies[14](jobs);
    replies[15]();
    await wait(() => retry("Recurring") && content().includes("Change time"));
    expect(content()).toContain("out of date");
    Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Change time")!.click();
    const draft = () => document.querySelector<HTMLInputElement>(".job-time input");
    await wait(draft);
    const field = draft()!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "2030-02-02T10:00");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    calls.length = 0;
    retry("Recurring")!.click();
    replies[16]([]);
    await wait(() => !retry("Recurring"));
    expect(calls).toEqual(["GET /api/profiles/east/schedules?offset=0&listOnly=1"]);
    expect(draft()?.value).toBe("2030-02-02T10:00");
    reconnect();
    await wait(() => replies.length === 19);
    replies[17]();
    replies[18]([]);
    await wait(() => retry("Upcoming"));
    expect(content()).toContain("Digest");
    retry("Upcoming")!.click();
    replies[19](jobs);
    await wait(() => !retry("Upcoming"));
    expect(draft()?.value).toBe("2030-02-02T10:00");
  } finally {
    root.unmount();
    globalThis.fetch = original;
  }
});

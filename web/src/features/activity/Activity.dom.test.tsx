import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { AlwaysOk, SentMessage } from "../../lib/api";

mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));GlobalRegistrator.register({ url: "http://localhost:4000/#/demo" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, EventSource: class { addEventListener() {} close() {} } });
afterAll(() => GlobalRegistrator.unregister());
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { Activity } = await import("./Activity");
const { HistoryList } = await import("./history");

const row = (n: number, more: Partial<SentMessage> = {}): SentMessage => ({ id: `m_${n}`, at: "2026-12-23T10:00:00.000Z", board: "b", ticketId: "t_1", title: "Book", to: `Person ${n}`, where: "WhatsApp", text: "Hello", via: "phone", ...more });
const rule: AlwaysOk = { id: "ok_1", kind: "status", where: "Slack", to: "#mobile-core", place: '#mobile-core, thread "Login fix"', at: "2026-12-23T10:00:00.000Z", used: 3 };
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const click = (label: string) => act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!.click());
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  mock.restore();
});

test("lists what is always OK and what went out, a page at a time; Remove takes one away", async () => {
  spyOn(api, "alwaysOk").mockImplementation(() => Promise.resolve([rule]));
  spyOn(api, "activity").mockResolvedValue({ items: [] });
  let fail = true;
  const page = spyOn(api, "activityHistory").mockImplementation(async (_, before) => {
    if (before && fail) throw Error("Offline");
    const sent = before ? [row(1, { via: "always" }), row(0, { ticketId: null, bot: "pip1", title: "Pip's chat" })] : [row(3, { approvedText: "Different" }), row(2, { edited: true })];
    return {
      before: before ? null : "cursor", missing: ["scheduled", "look"],
      rows: sent.map(m => ({ key: m.id, board: "b", boardName: "Book", who: null, at: m.at, message: m,
        title: m.title, text: m.text, open: { to: "here" }, kinds: ["sent"], outcome: "sent" })),
    };
  });
  const remove = spyOn(api, "removeAlwaysOk").mockImplementation(() => Promise.resolve(rule));
  const opened: string[] = [];
  await act(async () => root.render(<Activity list={new HistoryList("sent")} choose={() => {}} onDream={() => {}} onOpenTicket={(b, id) => opened.push(`${b}/${id}`)} onOpenChat={(bot) => opened.push(bot)} />));
  const text = () => host.textContent!;
  expect(text()).toContain('Slack, #mobile-core, thread "Login fix" · used 3 times');
  expect(text()).toContain("To Person 3, WhatsApp");  const expand = async () => act(async () => host.querySelectorAll<HTMLButtonElement>(".activity-line[aria-expanded=false]").forEach(b => b.click()));
  await expand();
  expect(text()).toContain("This is not the text you approved");
  expect(text()).toContain("Could not load Scheduled, Look around");
  expect(text()).toContain("you tapped Send on your phone");
  expect(text()).toContain("you edited it, then sent");
  expect(text()).not.toContain("Person 1");
  await click("Show more");
  expect(text()).toContain("Older activity could not be loaded");
  expect(text()).toContain("Person 3");
  fail = false;
  await act(async () => host.querySelector<HTMLButtonElement>(".activity-state button")!.click());
  await expand();
  expect(page.mock.calls.map((c) => c[1])).toEqual([null, "cursor", "cursor"]);
  expect(text()).toContain("always OK");
  expect(text()).toContain("Person 1");
  expect(document.body.textContent).not.toContain("Show more");
  await click("Remove");
  expect(remove.mock.calls).toEqual([["ok_1"]]);
  expect(text()).toContain("Nothing goes out without asking you.");
  await click("Open the ticket");
  await click("Open Pip's chat");
  expect(opened).toEqual(["b/t_1", "pip1"]);
});

test("fresh work waits while reading, then replaces the ticket. A task never claims its parent finished", async () => {
  const list = new HistoryList();
  const page = (later: boolean) => ({ before: null, missing: [], rows: [{
    key: "ticket:b/id", kinds: ["finished" as const], board: "b", boardName: "Book", who: { bot: null, ai: null, name: "pip" },
    title: "Spring", text: later ? "Check the size" : "Ordered", at: new Date(later ? 2000 : 1000).toISOString(),
    outcome: later ? "asked" as const : "finished" as const, open: { to: "ticket" as const, board: "b", id: "id" },
    via: { title: "Order paper", id: "task" }, origin: { kind: "schedule" as const, id: "job", name: "Morning check" },
  }] });
  spyOn(api, "activity").mockResolvedValue({ items: [] });
  const history = spyOn(api, "activityHistory").mockResolvedValue(page(false));
  await act(async () => root.render(<Activity list={list} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />));
  expect(host.textContent).toContain("@pip finished a task · Scheduled (Morning check)");
  host.querySelector(".activity-scroll")!.scrollTop = 190;
  history.mockResolvedValue(page(true));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(host.textContent).toContain("Ordered");
  await click("New activity");
  expect(host.querySelectorAll(".activity-line")).toHaveLength(1);
  expect(host.textContent).toContain("stopped to ask you on a task");
  expect(host.textContent).not.toContain("Ordered");
  expect(host.querySelector(".activity-scroll")!.scrollTop).toBe(0);
});

test("the first load failing shows retry, never an empty result", async () => {
  const list = new HistoryList();
  spyOn(api, "activity").mockResolvedValue({ items: [] });
  const history = spyOn(api, "activityHistory").mockRejectedValue(Error("offline"));
  await act(async () => root.render(<Activity list={list} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />));
  expect(host.textContent).toContain("Activity could not be loaded");
  expect(host.textContent).not.toContain("No activity yet");
  history.mockResolvedValue({ rows: [], missing: [], before: null });
  await click("Try again");
  expect(host.textContent).toContain("No activity yet");
});

test("Back mounts visible blocks expanded before restoring scroll, even if previously measured collapsed", async () => {
  const list = new HistoryList();
  const item = { key: "look:1", kinds: ["look" as const], board: "b", boardName: "Book", who: null,
    title: "Quiet", text: "All clear", fold: "look:pip", at: new Date().toISOString(),
    outcome: "nothing" as const, open: { to: "here" as const } };
  spyOn(api, "activity").mockResolvedValue({ items: [] });
  spyOn(api, "activityHistory").mockResolvedValue({ before: null, missing: [], rows: [item] });
  const original = window.IntersectionObserver;
  const seen: IntersectionObserverCallback[] = [];
  window.IntersectionObserver = class {
    constructor(cb: IntersectionObserverCallback) { seen.push(cb); }
    observe(el: HTMLElement) { Object.defineProperty(el, "offsetHeight", { value: 90 }); }
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  try {
    const page = <Activity list={list} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />;
    await act(async () => root.render(page));
    await act(async () => seen[0]([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));
    await act(async () => host.querySelector<HTMLButtonElement>(".activity-line")!.click());
    host.querySelector(".activity-scroll")!.scrollTop = 195;
    await act(async () => root.render(null));
    await act(async () => root.render(page));
    expect(host.querySelector(".activity-details")?.textContent).toContain("All clear");
    expect(host.querySelector(".activity-scroll")?.scrollTop).toBe(195);
  } finally { window.IntersectionObserver = original; }
});

test("older AI, anonymous result, deleted scheduled ticket and Dreaming each say who did what", async () => {
  const list = new HistoryList();
  const old = { key: "z-old", kinds: ["finished" as const], board: "b", boardName: "Book", who: { ai: "codex", bot: null, name: null },
    title: "Spring", text: "Printed", at: new Date().toISOString(), outcome: "finished" as const, open: { to: "here" as const } };
  spyOn(api, "activity").mockResolvedValue({ items: [] });
  spyOn(api, "activityHistory").mockResolvedValue({ before: null, missing: [], rows: [
    old, { ...old, key: "unknown", who: { ...old.who, ai: null } },
    { ...old, key: "job", kinds: ["scheduled"], outcome: "did" },
    { ...old, key: "dream", who: null, kinds: ["learned"], learned: 2, title: "Use dates", text: "And: add page numbers", outcome: "learned" },
  ] });
  await act(async () => root.render(<Activity list={list} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />));
  const words = [...host.querySelectorAll(".activity-line")].map(el => el.textContent);
  expect(words[0]).toStartWith("Codex finished");
  expect(host.querySelector(".activity-line .av")).toBeTruthy();
  expect(words[1]).toStartWith("Finished · Book");
  expect(words[2]).toStartWith("Codex ran a schedule");
  expect(words[3]).toStartWith("Dreaming learned 2 things");
  expect(words[3]).toContain("Use datesAnd: add page numbers");
});

for (const change of ["last output", "working list", "text"]) {
  test(`${change} changes quietly when the reader returns to the top`, async () => {
    const list = new HistoryList();
    const work = { profile: "book", profileName: "Book", state: "working" as const, who: null, id: "task", title: "Cover", startedAt: null, lastOutputAt: "first" };
    const row = { key: "done", kinds: ["finished" as const], board: "book", boardName: "Book", who: null,
      title: "Spring", text: "Printed", at: new Date().toISOString(), outcome: "finished" as const, open: { to: "here" as const } };
    const current = spyOn(api, "activity").mockResolvedValue({ items: [work] });
    const history = spyOn(api, "activityHistory").mockResolvedValue({ before: null, missing: [], rows: [row] });
    await act(async () => root.render(<Activity list={list} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />));
    const el = host.querySelector(".activity-scroll")!;
    el.scrollTop = 170;
    const items = change === "working list" ? [] : [{ ...work, lastOutputAt: change === "last output" ? "later" : "first" }];
    current.mockResolvedValue({ items });
    const text = change === "text" ? "Reprinted" : "Printed";
    history.mockResolvedValue({ before: null, missing: [], rows: [{ ...row, text }] });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(host.querySelector(".activity-new")).toBeNull();
    expect(el.scrollTop).toBe(170);
    expect(list.working).toEqual([work]);
    expect(host.querySelector(".activity-summary")?.textContent).toBe("Printed");
    await act(async () => { el.scrollTop = 0; el.dispatchEvent(new Event("scroll")); });
    expect(list.working).toEqual(items);
    expect(host.querySelector(".activity-summary")?.textContent).toBe(text);
  });
}

for (const trigger of ["observer", "tap", "failed refresh", "changed filter"]) {
  test(`paging during refresh: ${trigger}`, async () => {
    const saved = window.IntersectionObserver;
    let intersect!: () => void;
    window.IntersectionObserver = class {
      constructor(private cb: IntersectionObserverCallback) {}
      observe(el: HTMLElement) {
        if (el.matches(".activity-more")) intersect = () => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    try {
      const page = (title: string, before: string | null) => ({ before, missing: [], rows: [{
        key: title, title, at: new Date(title === "Older" ? 0 : 1000).toISOString(), kinds: ["look" as const],
        who: null, board: null, boardName: null, text: "", outcome: "did" as const, open: { to: "here" as const },
      }] });
      const refresh = Promise.withResolvers<ReturnType<typeof page>>();
      const older = Promise.withResolvers<ReturnType<typeof page>>();
      spyOn(api, "activity").mockResolvedValue({ items: [] });
      const history = spyOn(api, "activityHistory")
        .mockResolvedValueOnce(page("First", "cursor"))
        .mockReturnValueOnce(refresh.promise)
        .mockImplementation((kind, cursor) => kind === "look" ? Promise.resolve(page("Filtered", null)) : older.promise);
      const list = new HistoryList();
      const render = (l: typeof list) => act(async () => root.render(<Activity key={l.kind} list={l} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />));
      await render(list);
      host.querySelector(".activity-scroll")!.scrollTop = 150;
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(history).toHaveBeenCalledTimes(2);
      await act(async () => {
        const more = host.querySelector<HTMLButtonElement>(".activity-more")!;
        if (trigger === "tap") { more.click(); more.click(); }
        else { intersect(); intersect(); }
      });
      if (trigger === "changed filter") await render(new HistoryList("look"));
      await act(async () => {
        if (trigger === "failed refresh") refresh.reject(Error("offline"));
        else refresh.resolve(page("First", "cursor"));
      });
      await act(async () => { older.resolve(page("Older", null)); });
      expect(history.mock.calls.filter(([, cursor]) => cursor === "cursor")).toHaveLength(1);
      if (trigger === "changed filter") {
        expect(host.textContent).toContain("Filtered");
        expect(host.textContent).not.toContain("Older");
        expect(list.before).toBe("cursor");
      } else {
        expect(host.textContent).toContain("Older");
        expect(list.before).toBeNull();
      }
    } finally { window.IntersectionObserver = saved; }
  });
}

test("scrolling to a visible end loads once even without another observer notification", async () => {
  const list = new HistoryList();
  const item = { key: "first", title: "First", at: new Date(1000).toISOString(), kinds: ["look" as const],
    who: null, board: null, boardName: null, text: "", outcome: "did" as const, open: { to: "here" as const } };
  spyOn(api, "activity").mockResolvedValue({ items: [] });
  const history = spyOn(api, "activityHistory")
    .mockResolvedValueOnce({ before: "cursor", missing: [], rows: [item] })
    .mockResolvedValueOnce({ before: null, missing: [], rows: [{ ...item, key: "older", title: "Older", at: new Date(0).toISOString() }] });
  await act(async () => root.render(<Activity list={list} choose={() => {}} onOpenChat={() => {}} onDream={() => {}} onOpenTicket={() => {}} />));
  const el = host.querySelector(".activity-scroll")!;
  Object.defineProperties(el, { scrollHeight: { value: 396374 }, clientHeight: { value: 744 } });
  await act(async () => {
    el.scrollTop = 395630;
    el.dispatchEvent(new Event("scroll"));
    el.dispatchEvent(new Event("scroll"));
  });
  expect(history.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "cursor"]);
  expect(host.textContent).toContain("Older");
});

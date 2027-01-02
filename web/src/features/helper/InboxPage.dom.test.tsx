import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { InboxPage } = await import("./InboxPage");
const { inboxRows } = await import("./inboxRows");

test("an urgent card says what is asked and has its ticket's Mark done and Snooze; a row drops a repeated summary", async () => {
  const at = new Date().toISOString();
  const items = [
    { profile: "p", profileName: "P", id: "t_1", title: "Willow Bay kitchen", ask: "Shall I send the price?", attention: { kind: "reply", label: "New reply", since: at } },
    { profile: "p", profileName: "P", id: "t_2", title: "Quotation", ask: "Try this: Open the page", attention: { kind: "review", label: "Ready for review", since: at } },
  ] as any[];
  const view = { open: 1, handled: [], waiting: [{ id: "a", board: "p", boardName: "P", ticketId: "t_1", key: "p/t_1", tickets: 1, oneLine: "Willow Bay replied", at, reminders: 1 }] } as any;
  const did: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const status = { on: true, line: "", lines: { "p/t_1": "Urgent: told your phone 0:56, next reminder 1:26", "p/t_2": "In the 7:00 summary: Ready for review" } };
  act(() => root.render(createElement(InboxPage, {
    items, rows: inboxRows(items, [], view.waiting), alerts: { view, state: "ready", load: () => {}, retry: () => {} }, inboxState: "ready", retryInbox: () => {},
    helper: { status, onShouldHavePinged: () => {}, onNoticeSeen: () => {} },
    onPick: () => {}, onMarkDone: (i: any) => did.push(`done ${i.id}`), onSnooze: (i: any, _on: boolean, len = "day") => did.push(`snooze ${i.id} ${len}`), onSnoozeAll: () => {}, onSetupPush: () => {},
  } as any)));
  try {
    const card = host.querySelector(".alert-card")!;
    expect(card.querySelector(".alert-ask")!.textContent).toBe("Shall I send the price?");
    expect(card.querySelector(".alert-meta")!.textContent).toContain("Told your phone 0:56, next reminder 1:26");
    expect(card.textContent).not.toContain("reminded");
    expect([...host.querySelectorAll(".inbox-title")].map((e) => e.textContent)).toEqual(["Quotation"]);
    expect(host.querySelector(".inbox-why")!.textContent).toBe("Ready for review · just now");
    // What to try is one line of its own, said once, and brief on a phone; a question isn't.
    expect(host.querySelector(".inbox-ask.brief")!.textContent).toBe("Try this: Open the page");
    expect(host.textContent!.split("Open the page")).toHaveLength(2);
    expect(card.querySelector(".alert-ask")!.className).toBe("alert-ask");
    const wait = () => act(() => new Promise((r) => setTimeout(r, 500)));
    act(() => card.querySelector<HTMLButtonElement>(".alert-more-btn")!.click());
    expect([...card.querySelectorAll(".menu-item .menu-label")].map((e) => e.firstChild!.textContent)).toEqual([
      "Mark done", "Snooze for an hour", expect.stringMatching(/^Snooze until (tomorrow 9:00|9:00 today)$/), "Snooze for a day", "Stop reminders", "Not urgent", "Details",
    ]);
    act(() => card.querySelector<HTMLButtonElement>(".menu-item")!.click());
    await wait();
    act(() => { card.querySelector(".alert-open")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true })); });
    await wait();
    expect(did).toEqual(["done t_1", "snooze t_1 day"]);
    // The same key still held (or held since the card above it went) does nothing.
    act(() => { card.querySelector(".alert-open")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", repeat: true, bubbles: true })); });
    act(() => { card.querySelector(".alert-open")!.dispatchEvent(new KeyboardEvent("keydown", { key: "d", repeat: true, bubbles: true })); });
    await wait();
    expect(did).toHaveLength(2);
    act(() => card.querySelector<HTMLButtonElement>(".alert-more-btn")!.click());
    act(() => card.querySelectorAll<HTMLButtonElement>(".menu-item")[1].click());
    await wait();
    expect(did[2]).toBe("snooze t_1 hour");
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("a finished ticket's last reply is muted, what to try isn't, and only Mark done is outlined", () => {
  const at = new Date().toISOString();
  const item = (id: string, ask: string | undefined, kind: string, label: string) => ({ profile: "p", profileName: "P", id, title: id, ask, attention: { kind, label, since: at } });
  const items = [
    item("t_said", "The cart keeps its cakes.", "review", "Ready for review"),
    item("t_try", "Try this: Open the page", "review", "Ready for review"),
    item("t_none", "No way to try this given. Check the work before you rely on it.", "review", "Ready for review"),
    item("t_ask", "Which logo?", "questions", "Needs your answer"),
    item("t_send", "To Ann on Slack: Hi Ann", "questions", "Send to Ann?"),
    item("t_urgent", "The price list is ready.", "review", "Ready for review"),
  ] as any[];
  const view = { open: 1, handled: [], waiting: [{ id: "a", board: "p", boardName: "P", ticketId: "t_urgent", key: "p/t_urgent", tickets: 1, oneLine: "Willow Bay replied", at, reminders: 0 }] } as any;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const status = { on: true, line: "", lines: { "p/t_said": "In the 7:00 summary: Ready for review" } };
  act(() => root.render(createElement(InboxPage, {
    items, rows: inboxRows(items, [], view.waiting), alerts: { view, state: "ready", load: () => {}, retry: () => {} }, inboxState: "ready", retryInbox: () => {},
    helper: { status, onShouldHavePinged: () => {}, onNoticeSeen: () => {} },
    onPick: () => {}, onMarkDone: () => {}, onSnooze: () => {}, onSnoozeAll: () => {}, onSetupPush: () => {},
  } as any)));
  try {
    const row = (id: string) => host.querySelector(`[data-entry="p/${id}"]`)!.closest(".inbox-entry")!;
    const ask = (id: string) => row(id).querySelector(".inbox-ask")!.className;
    expect(ask("t_said")).toBe("inbox-ask brief said");
    expect(ask("t_try")).toBe("inbox-ask brief");
    expect(ask("t_none")).toBe("inbox-ask brief");
    expect(ask("t_ask")).toBe("inbox-ask");
    expect(host.querySelector(".alert-ask")!.className).toBe("alert-ask brief said");
    // Said once: the grey line doesn't say it again.
    expect(row("t_said").querySelector(".inbox-why")!.textContent).toBe("Ready for review · just now");
    const main = (id: string) => { const b = row(id).querySelector(".inbox-actions > .btn")!; return [b.textContent, b.classList.contains("primary")]; };
    expect(main("t_said")).toEqual(["Mark done", false]);
    expect(main("t_ask")).toEqual(["Answer", true]);
    // A message to send is opened and read, not answered: the board's own word.
    expect(main("t_send")).toEqual(["Check", true]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("\"Needs you\" is a visible heading only under Urgent; Answer and the row open the ticket their own way", () => {
  const at = new Date().toISOString();
  const items = [{ profile: "p", profileName: "P", id: "t_ask", title: "Logo", ask: "Which logo?", attention: { kind: "questions", label: "Needs your answer", since: at } }] as any[];
  const waiting = [{ id: "a", board: "p", boardName: "P", ticketId: "t_other", key: "p/t_other", tickets: 1, oneLine: "Willow Bay replied", at, reminders: 0 }];
  const did: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const draw = (list: any[], urgent: any[]) => act(() => root.render(createElement(InboxPage, {
    items: list, rows: inboxRows(list, [], urgent as any), alerts: { view: { open: urgent.length, handled: [], waiting: urgent }, state: "ready", load: () => {}, retry: () => {} }, inboxState: "ready", retryInbox: () => {},
    onPick: () => did.push("open"), onAnswer: () => did.push("answer"), onMarkDone: () => {}, onSnooze: () => {}, onSnoozeAll: () => {}, onSetupPush: () => {},
  } as any)));
  const head = () => host.querySelector("#needs-you-title")!;
  try {
    for (const list of [items, []]) {
      draw(list, []);
      expect(head().className).toBe("sr-only");
      expect(host.querySelector("section")!.getAttribute("aria-labelledby")).toBe("needs-you-title");
    }
    draw(items, waiting);
    expect(head().className).toBe("phone-inbox-head");
    expect(head().textContent).toBe("Needs you · 1");
    act(() => host.querySelector<HTMLButtonElement>(".inbox-actions > .btn")!.click());
    act(() => host.querySelector<HTMLButtonElement>(".inbox-item")!.click());
    expect(did).toEqual(["answer", "open"]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("an urgent card leaves out a question its alert already says, and says any other", () => {
  const at = new Date().toISOString();
  const items = [
    { profile: "p", profileName: "P", id: "t_same", title: "Bags", ask: "Which logo goes on the bags?", attention: { kind: "questions", label: "Answer 1 question", since: at } },
    { profile: "p", profileName: "P", id: "t_cut", title: "Boxes", ask: "Which ribbon goes on the boxes for the wedding?", attention: { kind: "questions", label: "Answer 1 question", since: at } },
  ] as any[];
  const alert = (id: string, oneLine: string) => ({ id, board: "p", boardName: "P", ticketId: id, key: `p/${id}`, tickets: 1, oneLine, at, reminders: 0 });
  const waiting = [alert("t_same", "Cake shop: which logo  goes on the bags? They print at 3."), alert("t_cut", "Which ribbon goes on the bo…")];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() => root.render(createElement(InboxPage, {
    items, rows: inboxRows(items, [], waiting as any), alerts: { view: null, state: "ready", load: () => {}, retry: () => {} }, inboxState: "ready", retryInbox: () => {},
    onPick: () => {}, onMarkDone: () => {}, onSnooze: () => {}, onSnoozeAll: () => {}, onSetupPush: () => {},
  } as any)));
  try {
    // A cut alert doesn't have the whole question, so it still stands below.
    expect([...host.querySelectorAll(".alert-card")].map((c) => c.querySelector(".alert-ask")?.textContent)).toEqual([undefined, "Which ribbon goes on the boxes for the wedding?"]);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

test("phone Inbox saves a watcher from JobSheet, shows a failure in place and keeps problems under the header", async () => {
  Object.assign(globalThis, { EventSource: class { addEventListener() {} close() {} } });
  const { InboxHeader } = await import("./InboxHeader");
  const { setHelperStatus, useHelper } = await import("./helper");
  window.happyDOM.setInnerWidth(390);
  const original = globalThis.fetch;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const mate = (name: string) => ({ name, handle: name, label: name, canWork: true, runsOn: { ai: "claude" } });
  const team = { jobs: [{ id: "alerts", kind: "alerts", scope: "global", who: "Pip" }],
    teammates: [mate("Pip"), mate("Mira"), { ...mate("Bo"), scope: "board" }] };
  const status = { on: true, line: "Pip is watching", by: mate("Pip"), lastCheckAt: new Date().toISOString(), lines: {} };
  let fail = true, watcher = "Pip";
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (path.endsWith("/teammates")) return Response.json(team);
    if (path.endsWith("/jobs")) {
      if (fail) return Response.json({ error: "Save failed" }, { status: 409 });
      watcher = JSON.parse(String(init.body)).jobs.alerts;
      return Response.json(team);
    }
    return Response.json({ ...status, by: mate(watcher) });
  }) as unknown as typeof fetch;
  function Screen({ total }: { total: number | null }) {
    const { status } = useHelper();
    return createElement("div", null,
      createElement(InboxHeader, { team: team as any, status, slug: "east", total, search: () => {} }),
      createElement(InboxPage, { helper: { status }, rows: inboxRows([], [], []), items: [],
        alerts: { state: "ready", view: { waiting: [] } }, inboxState: "ready", onSetupPush: () => {} } as any));
  }
  const click = async (selector: string) => act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
  try {
    await act(async () => { setHelperStatus(status as any); root.render(createElement(Screen, { total: 3 })); });
    expect(host.textContent).toContain("Pip is watching · 3 need you on all boards");
    expect(host.querySelector('.inbox-watcher small svg[width="12"][aria-hidden="true"]')).toBeTruthy();
    expect(host.querySelector(".inbox-count")?.textContent).toBe("3 need you on all boards");
    expect(host.querySelector(".phone-inbox-status")).toBeNull();
    await click(".inbox-watcher");
    expect(document.body.textContent).toContain("Checked at");
    expect(document.querySelector("[role=radio][aria-disabled]")?.textContent).toContain("Only on this board");
    await click("[role=radio]:nth-child(2)");
    expect(document.querySelector(".modal")?.textContent).toContain("Save failed");
    fail = false;
    await click("[role=radio]:nth-child(2)");
    expect(host.textContent).toContain("Mira is watching");
    expect(document.querySelector(".modal")).toBeNull();
    for (const key of ["problem", "paused"]) {
      act(() => { setHelperStatus({ ...status, [key]: true, line: key + " until tomorrow" } as any); });
      expect(host.querySelector(".helper-status.red")?.textContent).toContain(key + " until tomorrow");
      expect(host.textContent).not.toContain("is watching");
    }
    act(() => setHelperStatus({ ...status, on: false } as any));
    expect(host.querySelector(".inbox-watcher")).toBeNull();
    expect(host.querySelector(".phone-title")?.textContent).toBe("Inbox3 need you on all boards");
    act(() => root.render(createElement(Screen, { total: null })));
    expect(host.querySelector(".phone-title")?.textContent).toBe("Inbox");
    act(() => root.render(createElement(InboxHeader, { status: status as any, slug: null, team: null, total: 3, search: () => {} })));
    expect(host.textContent).toContain("Pip is watching");
    expect(host.querySelector(".phone-title svg")).toBeNull();
    // With Chat alone the app has no board list yet. The picker reads the Chat home.
    await act(async () => root.render(createElement(InboxHeader, { status: status as any, slug: "home", team: null, total: 0, search: () => {} })));
    expect(!!host.querySelector(".inbox-watcher")).toBe(true);
    await click(".inbox-watcher");
    expect(document.querySelectorAll("[role=radio]")).toHaveLength(3);
  } finally {
    act(() => root.unmount());
    host.remove();
    globalThis.fetch = original;
    window.happyDOM.setInnerWidth(1280);
  }
});

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/#/b/root?tab=family" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => GlobalRegistrator.unregister());
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} } });
globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("../../lib/api");
const { FamilyTab, GatherDialog } = await import("./FamilyTab");
api.familyView = async () => [];

test("Back to Tasks restores Done, the second page and row focus only on the original entry", async () => {
  const panel = document.createElement("div");
  panel.className = "panel-tasks";
  document.body.append(panel);
  const root = createRoot(panel);
  const ticket = { id: "root", title: "Project", status: "ready" } as Ticket;
  const tickets = [ticket, ...Array.from({ length: 60 }, (_, i) => ({
    id: String(i), title: "Finished " + i, status: "done", partOf: "root", createdAt: i,
  } as unknown as Ticket))];
  tickets.push({ id: "nested", title: "Nested", status: "done", partOf: "0" } as Ticket);
  tickets.push({ id: "going", title: "Going", status: "in_progress", running: true, partOf: "root",
    runPlan: { items: [{ text: "Review it", state: "doing" }] } } as unknown as Ticket);
  const render = async (key: number) => act(async () => {
    root.render(<FamilyTab key={key} slug="b" profile={{ slug: "b" } as Profile} ticket={ticket} tickets={tickets}
      planTasks={[]} onError={() => {}} onAddMore={() => {}} onOpenTicket={() => history.pushState(null, "", "#/b/child")} />);
  });
  const click = (selector: string) => act(() => panel.querySelector<HTMLButtonElement>(selector)!.click());
  history.replaceState({ ckDepth: 1 }, "");
  await render(1);
  click(".ft-done-fold");
  click(".show-more-row");
  click("button.ft-chev");
  click(".ft-plan-btn");
  const last = panel.querySelector<HTMLButtonElement>('[title="Nested"]')!;
  act(() => last.click());
  click(".ft-peek-btns button");
  history.back();
  await render(2);
  expect(history.state.ckDepth).toBe(1);
  expect(panel.querySelector(".ft-done-fold")?.getAttribute("aria-expanded")).toBe("true");
  expect(panel.querySelectorAll(".ft-open")).toHaveLength(62);
  expect(panel.querySelector(".ft-plan-list")).toBeTruthy();
  expect(document.activeElement?.getAttribute("title")).toBe(last.title);
  history.forward();
  expect(location.hash).toBe("#/b/child");
  history.back();
  let finish!: () => void;
  api.familyView = () => new Promise(resolve => { finish = () => resolve([]); });
  await render(3);
  const fold = panel.querySelector<HTMLButtonElement>(".ft-done-fold")!;
  fold.focus();
  fold.dispatchEvent(new Event("wheel", { bubbles: true }));
  await act(async () => finish());
  expect(document.activeElement).toBe(fold);

  api.familyView = async () => [];
  tickets.splice(tickets.findIndex(t => t.title === last.title), 1);
  await render(4);
  expect(document.activeElement?.getAttribute("title")).toBe("Finished 0");
  history.pushState(history.state, "", "#/other/root?tab=family");
  await render(5);
  expect(panel.querySelector(".ft-done-fold")?.getAttribute("aria-expanded")).toBe("false");
  history.pushState(null, "", "#/b/root?tab=family");
  await render(6);
  expect(panel.querySelector(".ft-done-fold")?.getAttribute("aria-expanded")).toBe("false");
  act(() => root.unmount());
});

for (const scenario of ["loading", "late success", "late error", "ABA", "board", "ticket", "leave", "retry"]) {
  test("task report: " + scenario, async () => {
    const panel = document.createElement("div");
    document.body.append(panel);
    const root = createRoot(panel);
    const errors: string[] = [];
    const replies: Array<(body?: string) => void> = [];
    const original = api.outputText;
    api.outputText = () => new Promise((resolve, reject) => {
      replies.push(body => body ? resolve(body) : reject(new Error("404 Not Found")));
    });
    api.familyView = async () => ["Amber", "Blue"].map(id => ({
      id, report: true, depth: 1, parent: "root", model: null, effort: null, costUsd: 0,
      needsYou: false, summary: null, finishedAt: null,
    }));
    const render = (slug = "b", id = "root") => act(async () => {
      const ticket = { id, title: "Project", status: "ready" } as Ticket;
      const tickets = [ticket, ...["Amber", "Blue"].map(title =>
        ({ id: title, title, status: "ready", partOf: id } as Ticket))];
      root.render(<FamilyTab slug={slug} profile={{ slug } as Profile} ticket={ticket} tickets={tickets}
        planTasks={[]} onError={msg => errors.push(msg)} onOpenTicket={() => {}} onAddMore={() => {}} />);
    });
    const click = (button: HTMLButtonElement) => act(() => button.click());
    const press = (label: string) => click(Array.from(panel.querySelectorAll("button")).find(b => b.textContent === label)!);
    const open = (name: string) => {
      click(panel.querySelector<HTMLButtonElement>(`.ft-open[title="${name}"]`)!);
      press("Read report");
    };
    const dialog = () => panel.querySelector(".modal");
    try {
      await render();
      open("Amber");
      if (scenario === "loading") {
        expect(dialog()?.textContent).toContain("Report: Amber");
        expect(dialog()?.querySelector('[role=status]')?.textContent).toContain("Loading");
        click(dialog()!.querySelector<HTMLButtonElement>('[aria-label=Close]')!);
        await act(async () => replies[0]("late"));
        expect(dialog()?.textContent).toBeUndefined();
      } else if (scenario === "retry") {
        await act(async () => replies[0]());
        expect(dialog()?.querySelector('[role=alert]')).toBeTruthy();
        press("Retry");
        expect(dialog()?.querySelector('[role=alert]')).toBeNull();
        await act(async () => replies[1]("**Recovered**"));
        expect(dialog()?.querySelector("strong")?.textContent).toBe("Recovered");
      } else if (scenario === "board" || scenario === "ticket" || scenario === "leave") {
        if (scenario === "leave") act(() => root.render(null));
        else await render(scenario === "board" ? "other" : "b", scenario === "ticket" ? "other" : "root");
        await render();
        await act(async () => replies[0](scenario === "leave" ? undefined : "old"));
        expect(dialog()?.textContent).toBeUndefined();
      } else {
        // Simulate selection changes even while the first request is pending.
        open("Blue");
        if (scenario === "ABA") open("Amber");
        await act(async () => replies.at(-1)!("**Current**"));
        await act(async () => replies[0](scenario === "late error" ? undefined : "old"));
        expect(dialog()?.textContent).toContain(scenario === "ABA" ? "Report: Amber" : "Report: Blue");
        expect(dialog()?.querySelector("strong")?.textContent).toBe("Current");
      }
      expect(errors).toEqual([]);
    } finally {
      act(() => root.unmount());
      panel.remove();
      api.outputText = original;
      api.familyView = async () => [];
    }
  });
}

for (const phone of [false, true]) {
  test(phone ? "phone preview owns focus and a Back step" : "desktop preview follows its trigger and closes back to it", async () => {
    const panel = document.createElement("div");
    document.body.append(panel);
    const root = createRoot(panel);
    const ticket = { id: "root", title: "Project", status: "ready" } as Ticket;
    const tickets = [ticket, ...["Amber", "Blue"].map(title =>
      ({ id: title, title, status: "ready", partOf: ticket.id } as Ticket))];
    history.replaceState({ ckDepth: 1 }, "", "#/b/root?tab=family");
    const width = window.innerWidth;
    window.happyDOM.setInnerWidth(phone ? 390 : 1280);
    try {
      await act(async () => root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={ticket}
        tickets={tickets} planTasks={[]} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />));
      const row = panel.querySelector<HTMLButtonElement>('.ft-open[title="Amber"]')!;
      row.focus();
      await act(async () => row.click());
      const preview = panel.querySelector(".ft-peek")!;
      if (phone) {
        expect(preview.closest('[aria-modal="true"]')?.contains(document.activeElement)).toBe(true);
        expect(history.state.ckDepth).toBe(2);
        const reverse = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
        document.activeElement!.dispatchEvent(reverse);
        expect(reverse.defaultPrevented).toBe(true);
        expect(document.activeElement?.textContent).toBe("Open ticket");
      } else {
        expect(row.nextElementSibling === preview).toBe(true);
        expect(row.getAttribute("aria-controls")).toBe(preview.id);
        expect(history.state.ckDepth).toBe(1);
      }
      const close = panel.querySelector<HTMLButtonElement>(".ft-peek-close, .modal-head button")!;
      close.focus();
      await act(async () => close.click());
      expect(document.activeElement === row).toBe(true);
      expect(panel.querySelector(".ft-peek")).toBeNull();
    } finally {
      act(() => root.unmount());
      panel.remove();
      window.happyDOM.setInnerWidth(width);
    }
  });
}

test("a row's ⋯ holds Show on board and Make it its own work, with the reason while the task runs", async () => {
  const panel = document.createElement("div");
  document.body.append(panel);
  const root = createRoot(panel);
  const saved: unknown[] = [];
  const original = api.setShowOnBoard;
  api.setShowOnBoard = (async (_: string, id: string, on: boolean) => { saved.push([id, on]); }) as typeof api.setShowOnBoard;
  const ticket = { id: "root", title: "Project", status: "ready" } as Ticket;
  const tickets = [ticket,
    { id: "idle", title: "Idle", status: "backlog", tool: true, partOf: "root" },
    { id: "busy", title: "Busy", status: "in_progress", running: true, tool: true, showOnBoard: true, partOf: "root" },
    { id: "card", title: "Card", status: "review", partOf: "root" },
  ] as Ticket[];
  const items = () => [...panel.querySelectorAll<HTMLButtonElement>("[role=menu] button")];
  const open = (title: string) => act(() => panel.querySelector<HTMLButtonElement>(`[aria-label="More for ${title}"]`)!.click());
  const click = (b: HTMLButtonElement) => act(async () => b.click());
  try {
    await act(async () => root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={ticket} tickets={tickets}
      planTasks={[]} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />));
    // Needs you, working, waiting.
    expect([...panel.querySelectorAll(".ft-row .ft-title")].map((e) => e.textContent)).toEqual(["Card", "Busy", "Idle"]);
    expect(panel.querySelector("input")).toBeNull();
    open("Busy");
    expect(items()[0].getAttribute("aria-checked")).toBe("true");
    expect(items()[1].getAttribute("aria-disabled")).toBe("true");
    expect(items()[1].textContent).toContain("Wait until it stops working");
    await click(items()[1]);
    expect(document.querySelector(".modal")).toBeNull();
    await click(items()[0]);
    expect(saved).toEqual([["busy", false]]);
    expect(items()).toEqual([]);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("More for Busy");
    open("Idle");
    await click(items()[0]);
    expect(saved[1]).toEqual(["idle", true]);
    open("Idle");
    await click(items()[1]);
    expect(document.querySelector(".modal")?.textContent).toContain('Make "Idle" its own work?');
    // A ticket gathered into the feature has a card already and is no task to lift out.
    open("Card");
    expect(items().map((b) => b.getAttribute("aria-checked"))).toEqual(["true"]);
  } finally {
    act(() => root.unmount());
    panel.remove();
    api.setShowOnBoard = original;
  }
});

test("on a phone only a row with a ⋯ menu lets its step line run on under it", async () => {
  api.familyView = async () => [];
  const panel = document.body.appendChild(document.createElement("div"));
  const root = createRoot(panel);
  const plan = { runPlan: { items: [{ text: "Build it", state: "doing" }] }, status: "in_progress", running: true };
  const ticket = { id: "own", title: "Main", main: true, ...plan } as unknown as Ticket;
  const task = { id: "task", title: "Task", tool: true, partOf: "own", parentId: "own", ...plan } as unknown as Ticket;
  // The feature's own row shows only from a group inside it.
  const group = { id: "grp", title: "Group", kind: "group", tool: true, partOf: "own", parentId: "own", status: "ready" } as unknown as Ticket;
  await act(async () => root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={group} tickets={[ticket, task, group]}
    planTasks={[]} onError={() => {}} onAddMore={() => {}} onOpenTicket={() => {}} />));
  const css = (await Bun.file(new URL("../../app/styles.css", import.meta.url)).text()).replace(/\/\*[\s\S]*?\*\//g, "");
  // The rules that make the line or its unfolded plan wider than its row.
  const wide = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, sel, body]) => /ft-plan-(btn|list)/.test(sel) && /calc\((100% \+|-1 \*) var\(--tap\)\)/.test(body)).map(([, sel]) => sel.trim());
  expect(wide).toHaveLength(2);
  const line = (id: string) => panel.querySelector(`[data-task-id="${id}"] .ft-plan-btn`)!;
  act(() => { (line("own") as HTMLButtonElement).click(); (line("task") as HTMLButtonElement).click(); });
  const hit = (id: string) => wide.map((s) => [...panel.querySelectorAll(s)].some((e) => e.closest("li")!.getAttribute("data-task-id") === id));
  expect(hit("task")).toEqual([true, true]);
  expect(hit("own")).toEqual([false, false]);
  act(() => root.unmount());
  panel.remove();
});

test("the feature's tab: count and Pause first, then Broken and Next, then the tasks without the feature's own row", async () => {
  const panel = document.body.appendChild(document.createElement("div"));
  const root = createRoot(panel);
  const original = api.featureStatus;
  const plan = { state: "running", wakeups: 3 };
  const main = { id: "top", title: "Shop", main: true, status: "in_progress", plan } as unknown as Ticket;
  const group = { id: "grp", title: "Checks", kind: "group", tool: true, partOf: "top", parentId: "top", status: "ready" } as unknown as Ticket;
  const task = { id: "one", title: "Cart", kind: "build", tool: true, partOf: "grp", parentId: "grp", status: "in_progress", running: true } as unknown as Ticket;
  const status = { saved: { next: "Build the email", broken: "The phone check", updatedAt: new Date().toISOString() },
    facts: { groups: [], loose: { total: 1, counts: { working: 1 } }, rounds: [], broken: [], paused: [], needsYou: [], prs: [] } };
  api.familyView = async () => [];
  api.featureStatus = (async () => status) as never;
  const show = (ticket: Ticket) => act(async () => root.render(<FamilyTab key={ticket.id} slug="b" profile={{ slug: "b" } as Profile} ticket={ticket} tickets={[main, group, task]}
    planTasks={[task]} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />));
  const text = (sel: string) => [...panel.querySelectorAll(sel)].map((e) => e.textContent);
  const click = (sel: string) => act(async () => panel.querySelector<HTMLButtonElement>(sel)!.click());
  try {
    await show(main);
    expect(text(".tstat-head")).toEqual(["0 of 1 donePause"]);
    expect(text(".tstat-k")).toEqual(["Broken", "Nextupdated just now"]);
    expect(text(".ft-title")).toEqual(["Checks", "Cart"]);
    expect(panel.textContent).not.toContain("checked in");
    await click(".tstat-more");
    expect(text(".tstat-facts")).toEqual(["Your teammate checked in 3 times"]);
    // Stuck: its word, its reason and both buttons.
    await show({ ...main, id: "top", plan: { ...plan, state: "stuck", reason: "Two tasks wait." } } as unknown as Ticket);
    expect(text(".tstat-head")).toEqual(["0 of 1 doneStuck"]);
    expect(text(".plan-reason")).toEqual(["Two tasks wait."]);
    expect(text(".plan-actions button")).toEqual(["Resume plan", "Mark plan done"]);
    // From a group: the whole feature, its top row too, and the group's own plan line.
    await show(group);
    expect(text(".ft-title")).toEqual(["Shop", "Checks", "Cart"]);
    expect(text(".plan-actions button")).toEqual(["Start plan"]);
    // No status to show: the state and Pause stay.
    api.featureStatus = async () => { throw new Error("offline"); };
    const lost = { ...main, id: "lost", statusAt: "x" } as Ticket;
    await act(async () => root.render(<FamilyTab key="lost" slug="b" profile={{ slug: "b" } as Profile} ticket={lost} tickets={[lost]}
      planTasks={[task]} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />));
    expect(text(".plan-head")).toEqual(["Plan · Running · 0 of 1 done"]);
    expect(text(".plan-actions button")).toEqual(["Pause"]);
  } finally {
    act(() => root.unmount());
    panel.remove();
    api.featureStatus = original;
  }
});

test("a finished task's row is its title and one line; its plan is in the preview, above the buttons", async () => {
  const run = { runCount: 1, lastRunAt: "2026-12-24T10:00:00.000Z", runEndedAt: "2026-12-24T10:07:30.000Z", status: "done", kind: "fix" };
  const runPlan = { at: run.runEndedAt, items: [
    { text: "Find it", state: "done", startedAt: run.lastRunAt, endedAt: "2026-12-24T10:02:00.000Z" },
    { text: "Repair it", state: "done", startedAt: "2026-12-24T10:02:00.000Z", endedAt: run.runEndedAt },
  ] };
  const tool = (start: string) => ({ run: start, ms: {}, open: null });
  const task = (id: string, extra: object = {}, partOf = "root") => ({ id, title: id, tool: true, partOf, parentId: partOf, ...run, runPlan, ...extra });
  const tickets = [
    { id: "root", title: "Project", main: true, status: "review" },
    task("One run"),
    task("Two runs", { runCount: 2 }),
    task("No start", { lastRunAt: null }),
    task("Bad time", { runEndedAt: "soon" }),
    task("Own tools", { runTools: tool("2026-12-24T09:59:59.996Z") }),
    task("Answered later", { runTools: tool("2026-12-24T10:05:00.000Z") }),
    task("Good test", { kind: "test", verdict: "passed" }),
    task("Nothing known", { kind: undefined, runCount: 0, runPlan: null }),
    task("Bad test", { kind: "test", verdict: "problem" }),
    task("Failed", { status: "review", outcome: "failed" }),
    task("Working", { status: "in_progress", running: true }),
    { id: "Group", title: "Group", kind: "group", tool: true, partOf: "root", parentId: "root", status: "ready" },
    task("In group", {}, "Group"),
    { id: "Open group", title: "Open group", kind: "group", tool: true, partOf: "root", parentId: "root", status: "ready" },
    task("Done in open group", {}, "Open group"),
    task("Going in open group", { status: "in_progress", running: true }, "Open group"),
  ] as unknown as Ticket[];
  api.familyView = async () => tickets.map((t) => ({ id: t.id, depth: 1, parent: "root", model: null, effort: null, costUsd: 0, needsYou: false, report: true,
    summary: "It works.", finishedAt: run.runEndedAt, runPlan: t.runPlan ?? null, runTools: t.runTools ?? null }));
  const width = window.innerWidth;
  for (const phone of [false, true]) {
    window.happyDOM.setInnerWidth(phone ? 390 : 1280);
    const panel = document.body.appendChild(document.createElement("div"));
    const root = createRoot(panel);
    try {
      await act(async () => root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={tickets[0]} tickets={tickets}
        planTasks={[]} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />));
      act(() => panel.querySelector<HTMLButtonElement>(".ft-done-fold")!.click());
      act(() => panel.querySelector<HTMLButtonElement>('[aria-label="Unfold Group"]')!.click());
      const row = (id: string) => panel.querySelector(`[data-task-id="${id}"]`)!;
      const line = (id: string) => row(id).querySelector(".ft-meta")?.textContent ?? null;
      expect(line("One run")).toBe("Fix · 7m");
      expect(line("Two runs")).toBe("Fix");
      expect(line("No start")).toBe("Fix");
      expect(line("Bad time")).toBe("Fix");
      expect(line("Own tools")).toBe("Fix · 7m");
      expect(line("Answered later")).toBe("Fix");
      expect(line("Good test")).toBe("Test · Passed · 7m");
      expect(line("Nothing known")).toBeNull();
      expect(line("In group")).toBe("Fix · 7m");
      expect(line("Group")).toContain("Done");
      for (const id of ["One run", "Good test", "In group"]) expect(row(id).querySelector(".ft-st, .ft-model, .ft-plan-btn")).toBeNull();
      // The others keep their model, status and plan line; so does a finished one in a group that still works.
      for (const id of ["Bad test", "Failed", "Working", "Done in open group"]) {
        expect(row(id).querySelector(".ft-model")).toBeTruthy();
        expect(row(id).querySelector(".ft-st")).toBeTruthy();
        expect(row(id).querySelector(".ft-plan-btn")).toBeTruthy();
      }
      const peek = async (id: string) => { await act(async () => row(id).querySelector<HTMLButtonElement>(".ft-open")!.click()); return panel.querySelector(".ft-peek")!; };
      const box = await peek("One run");
      expect(box.closest('[aria-modal="true"]') !== null).toBe(phone);
      expect([...box.children].map((e) => e.className)).toEqual(["muted small", "ft-peek-sum", "ft-peek-plan", "ft-peek-btns"]);
      expect(box.querySelector(".ft-peek-plan")!.textContent).toContain("Plan · 2 of 2 done");
      expect([...box.querySelectorAll(".plan-step-time")].map((e) => e.textContent)).toEqual(["2m", "5m"]);
      act(() => panel.querySelector<HTMLButtonElement>(".ft-peek-close, .modal-head button")!.click());
      expect((await peek("Failed")).querySelector(".ft-peek-plan")).toBeNull();
    } finally {
      act(() => root.unmount());
      panel.remove();
      window.happyDOM.setInnerWidth(width);
    }
  }
  api.familyView = async () => [];
});

/** The tab of a feature with these tasks, and what the board says is broken. */
const tasksTab = () => {
  const panel = document.createElement("div");
  document.body.append(panel);
  const root = createRoot(panel);
  const original = api.featureStatus;
  let broken: string[] = [];
  let answer: Promise<void> | null = null;
  api.featureStatus = async () => {
    const said = broken.map((id) => ({ id, title: id, state: "problem" }));
    await answer;
    return { saved: null, facts: { size: 5, counts: {}, groups: [], loose: { total: 0, counts: {} }, rounds: [], broken: said, paused: [], needsYou: [], prs: [] } } as never;
  };
  const top = { id: "root", title: "Project", status: "in_progress", main: true, createdAt: "0", updatedAt: "0" } as Ticket;
  return {
    show: (tasks: object[], isBroken: string[], when: Promise<void> | null = null) => act(async () => {
      broken = isBroken;
      answer = when;
      const tickets = [top, ...tasks.map((t, i) => ({ title: (t as Ticket).id, tool: true, parentId: "root", status: "done", outcome: "done", createdAt: String(i + 1), updatedAt: "1", ...t }) as Ticket)];
      root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={top} tickets={tickets} planTasks={[]} onError={() => {}} onAddMore={() => {}} onOpenTicket={() => {}} />);
    }),
    fold: () => act(() => panel.querySelector<HTMLButtonElement>(".ft-done-fold")!.click()),
    doneWords: () => panel.querySelector(".ft-done-fold")?.textContent?.trim(),
    rows: () => [...panel.querySelectorAll(".ft-row[data-task-id]")].map((li) => `${li.getAttribute("data-task-id")}: ${li.querySelector(".ft-st, .ft-done-facts")?.textContent}`),
    title: (id: string) => panel.querySelector(`[data-task-id="${id}"] .ft-open`)!.getAttribute("title"),
    end: () => { act(() => root.unmount()); panel.remove(); api.featureStatus = original; },
  };
};

test("a problem a test found goes to Done once the board stops listing it as broken", async () => {
  const tab = tasksTab();
  const found = (id: string) => ({ id, kind: "test", verdict: "problem" });
  try {
    await tab.show([found("shelf"), found("oven"), { id: "fix", kind: "fix" }], ["oven"]);
    expect(tab.rows()).toEqual(["oven: Found a problem"]);
    expect(tab.doneWords()).toBe("Done · 2");
    tab.fold();
    expect(tab.rows()).toEqual(["oven: Found a problem", "fix: Fix", "shelf: Test · Found a problem"]);
    tab.fold();
    // A problem found just now isn't in the answer yet: its row waits for the next one, also while that is on its way.
    let arrive!: () => void;
    await tab.show([found("shelf"), found("oven"), { id: "fix", kind: "fix" }, found("till")], ["oven", "till"], new Promise((ok) => { arrive = ok; }));
    expect(tab.rows()).toEqual(["till: Found a problem", "oven: Found a problem"]);
    await act(async () => arrive());
    expect(tab.rows()).toEqual(["till: Found a problem", "oven: Found a problem"]);
    expect(tab.doneWords()).toBe("Done · 2");
  } finally {
    tab.end();
  }
});

test("a waiting task says after what, with the full names in its title", async () => {
  const tab = tasksTab();
  const wait = (id: string, ...dependsOn: string[]) => ({ id, status: "backlog", outcome: null, dependsOn });
  try {
    await tab.show([
      wait("ship", "check", "write", "bake"), { id: "bake", planKey: "b", status: "in_progress", outcome: null }, { id: "plan" },
      wait("check", "b"), wait("write", "bake", "plan"), wait("clean", "plan"), { id: "burnt", status: "review", outcome: "failed" }, wait("again", "burnt"), wait("alone"),
    ], []);
    expect(tab.rows()).toEqual(["burnt: Failed", "bake: Working", "check: After bake", "write: After bake", "ship: After 3 tasks", "clean: Waiting", "again: After burnt", "alone: Waiting"]);
    expect(tab.title("ship")).toBe("ship\nAfter: check, write, bake");
    expect(tab.title("alone")).toBe("alone");
  } finally {
    tab.end();
  }
});

/** A main ticket with a running plan and `n` tasks; its status answers when the test says so. */
function heldTab(id: string) {
  const panel = document.body.appendChild(document.createElement("div"));
  let root = createRoot(panel);
  const original = api.featureStatus;
  const asked: { yes: (next: string) => void; no: () => void }[] = [];
  api.featureStatus = (() => new Promise((yes, no) => asked.push({
    yes: (next) => yes({ saved: { next }, facts: { groups: [], loose: { total: 2, counts: { working: 2 } }, rounds: [], broken: [], paused: [], needsYou: [], prs: [] } } as never),
    no: () => no(new Error("offline")),
  }))) as never;
  api.familyView = async () => [];
  const main = { id, title: "Shop", main: true, status: "in_progress", plan: { state: "running" } } as unknown as Ticket;
  const task = (t: string) => ({ id: `${id}-${t}`, title: t, tool: true, partOf: id, parentId: id, status: "in_progress", running: true }) as unknown as Ticket;
  return {
    asked,
    show: (n = 2) => act(async () => {
      const tasks = ["Cart", "Pay", "Mail"].slice(0, n).map(task);
      root.render(<FamilyTab slug="b" profile={{ slug: "b" } as Profile} ticket={main} tickets={[main, ...tasks]} planTasks={tasks} onError={() => {}} onOpenTicket={() => {}} onAddMore={() => {}} />);
    }),
    close: () => { act(() => root.unmount()); root = createRoot(panel); },
    say: (what: () => void) => act(async () => { what(); await Promise.resolve(); }),
    wait: (ms: number) => act(async () => { await Bun.sleep(ms); }),
    /** What is drawn: the status's Next, the older plan panel, the tasks, the waiting line. */
    drawn: () => [panel.querySelector(".tstat-v")?.textContent, panel.querySelector(".plan-head") && "old panel", panel.querySelectorAll(".ft-title").length, panel.querySelector("[role=status]")?.textContent?.trim()].filter((x) => x),
    end: () => { act(() => root.unmount()); panel.remove(); api.featureStatus = original; },
  };
}

test("until the feature's status is in the whole Tasks tab waits, so the list never drops; a later open starts finished", async () => {
  const tab = heldTab("held");
  try {
    await tab.show();
    expect(tab.drawn()).toEqual([]);
    await tab.wait(330);
    expect(tab.drawn()).toEqual(["Loading tasks…"]);
    await tab.say(() => tab.asked[0].yes("Build the email"));
    expect(tab.drawn()).toEqual(["Build the email", 2]);
    tab.close();
    await tab.show();
    expect(tab.drawn()).toEqual(["Build the email", 2]);
    await tab.say(() => tab.asked[1].yes("Try it on a phone"));
    expect(tab.drawn()).toEqual(["Try it on a phone", 2]);
    // A later answer that fails keeps what was there.
    tab.close();
    await tab.show();
    await tab.say(() => tab.asked[2].no());
    expect(tab.drawn()).toEqual(["Try it on a phone", 2]);
  } finally {
    tab.end();
  }
});

test("the chat and the Tasks tab share one status: the first answer draws both, and an older one never replaces a newer", async () => {
  const tab = heldTab("shared");
  const other = heldTab("shared");
  try {
    await tab.show();
    await other.show();
    expect(other.asked).toHaveLength(2);
    await tab.say(() => other.asked[1].yes("Build the email"));
    expect([tab.drawn(), other.drawn()]).toEqual([["Build the email", 2], ["Build the email", 2]]);
    await tab.say(() => other.asked[0].yes("Old"));
    expect([tab.drawn(), other.drawn()]).toEqual([["Build the email", 2], ["Build the email", 2]]);
  } finally {
    other.end();
    tab.end();
  }
});

test("a status that can't be loaded gives the older plan panel with the list", async () => {
  const tab = heldTab("fails");
  try {
    await tab.show();
    expect(tab.drawn()).toEqual([]);
    await tab.say(() => tab.asked[0].no());
    expect(tab.drawn()).toEqual(["old panel", 2]);
  } finally {
    tab.end();
  }
});

test("a list already on screen stays when the ticket becomes a feature and its first status is on its way", async () => {
  const tab = heldTab("grows");
  try {
    await tab.show(1);
    expect(tab.drawn()).toEqual(["old panel", 1]);
    await tab.show(3);
    expect(tab.asked).toHaveLength(1);
    expect(tab.drawn()).toEqual(["old panel", 3]);
    await tab.say(() => tab.asked[0].yes("Build the email"));
    expect(tab.drawn()).toEqual(["Build the email", 3]);
  } finally {
    tab.end();
  }
});

test("a status that doesn't answer for 10 seconds gives the list and the older plan panel", async () => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((f: () => void, ms?: number) => real(f, ms === 10_000 ? 500 : ms)) as never;
  const tab = heldTab("never");
  try {
    await tab.show();
    await tab.wait(350);
    expect(tab.drawn()).toEqual(["Loading tasks…"]);
    await tab.wait(300);
    expect(tab.drawn()).toEqual(["old panel", 2]);
  } finally {
    tab.end();
    globalThis.setTimeout = real;
  }
});

test("Add tickets: Cancel asks before the picks go, and closes at once without any", async () => {
  let closed = 0;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const at = "2026-12-26T00:00:00.000Z";
  const tickets = [{ id: "root", title: "Kitchen", status: "ready", updatedAt: at, createdAt: at }, { id: "other", title: "Kitchen tap", status: "ready", updatedAt: at, createdAt: at }] as unknown as Ticket[];
  const press = (s: string) => act(async () => { document.querySelector<HTMLElement>(s)!.click(); });
  try {
    await act(async () => root.render(<GatherDialog slug="b" top={tickets[0]} tickets={tickets} onError={() => {}} onClose={() => { closed++; }} />));
    const cancel = ".gather .form-actions .btn:not(.primary)";
    await press(cancel);
    expect([closed, !!document.querySelector(".confirm")]).toEqual([1, false]);
    await press(".gather-row input");
    await press(cancel);
    expect(document.querySelector(".confirm")?.textContent).toContain("Your changes here aren't saved yet.");
    expect(closed).toBe(1);
    await press(".confirm .btn");
    expect(document.querySelector<HTMLInputElement>(".gather-row input")!.checked).toBe(true);
    await press(cancel);
    await press(".confirm .danger");
    expect(closed).toBe(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

import { describe, expect, test } from "bun:test";
import { buildSnapshot, diffEvents, KIT_VERSION, LIMITS, pagedAnswer, pagedRefused, pageOffset, readRequest, type KitTheme, type KitTicket as Ticket } from "./kit";
import { cleanHtml, hostDocument, LOOK_CSP, lookDocument } from "./frame";
import type { InboxItem } from "../../lib/api/types/helper";

const theme: KitTheme = { mode: "light", colors: { bg: "#fff" }, font: "system-ui" };
let n = 0;
// Real board tickets carry more fields than the kit reads (body, a full claudeAccount...): the builder takes them too.
function t(p: Record<string, unknown>): Ticket {
  n++;
  return {
    id: `t_${n}`, title: `Ticket ${n}`, status: "backlog", order: n, sessionId: null, worktree: null, branch: null, prUrl: null,
    outcome: null, lastActivity: null, lastRunAt: null, runCount: 0, error: null, createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z", body: "", ...p,
  } as unknown as Ticket;
}
const inboxOf = (board: string, ids: string[]): InboxItem[] =>
  ids.map((id) => ({ profile: board, profileName: board, id, title: `Q ${id}`, attention: { kind: "questions", label: "Questions for you", since: "2026-12-01T00:00:00Z" } }));
const snap = (tickets: Ticket[], inbox: InboxItem[] = [], doneUnloaded = 0) =>
  buildSnapshot({ boardName: "kanban", tickets, doneUnloaded, inbox, board: "kanban", theme, claudeName: "Claude", now: new Date("2026-12-14T10:00:00Z") });

describe("the kit's board snapshot", () => {
  test("columns count the cards the board shows; Done adds the unloaded ones; queued counts as In progress", () => {
    const s = snap([t({ status: "backlog" }), t({ status: "ready" }), t({ status: "in_progress", running: true }), t({ status: "review" }), t({ status: "done" }),
      t({ status: "in_progress", tool: true })], [], 40);
    expect(s.type).toBe("board");
    expect(s.kit).toBe(KIT_VERSION);
    expect(Object.fromEntries(s.columns.map((c) => [c.id, c.count]))).toEqual({ backlog: 1, planning: 0, in_progress: 2, review: 1, done: 41 });
    expect(s.done.count).toBe(41);
    expect(s.running).toBe(1);
    expect(s.review.count).toBe(1);
  });

  test("features are main tickets with tasks or a status; each lists its tasks with role, account, mood and what it does", () => {
    const top = t({ main: true, status: "in_progress", title: "Gamify", familyCard: { tools: 2, running: [], costUsd: 0, line: null, waiting: null }, familyWorking: 1,
      runPlan: { items: [{ text: "Kit", state: "done" }, { text: "Switch", state: "doing" }], at: "", runStartedAt: null } });
    const plain = t({ main: true, status: "in_progress", title: "Just a ticket" });
    const build = t({ tool: true, partOf: top.id, kind: "build", status: "in_progress", running: true, lastActivity: "Running bun test", claudeAccount: { name: "B", chrome: false }, runStartedAt: "2026-12-14T09:00:00Z" });
    const test2 = t({ tool: true, partOf: top.id, kind: "test", status: "done" });
    const s = snap([top, plain, build, test2]);
    expect(s.features.map((f) => f.title)).toEqual(["Gamify"]);
    const f = s.features[0];
    expect(f).toMatchObject({ step: "Switch", working: true, tasksDone: 1, tasksTotal: 2, column: "in_progress" });
    expect(f.tasks[0]).toMatchObject({ id: build.id, role: "build", roleName: "Builder", account: "B", mood: "working", doing: "Running bun test", state: "working", ai: "claude" });
    expect(f.tasks[1]).toMatchObject({ id: test2.id, role: "test", state: "passed", mood: "done", doing: null });
  });

  test("kit 2: the lead's own account, face and line, and the Backlog in board order", () => {
    const top = t({ main: true, status: "planning", statusAt: "2026-12-01T00:00:00Z", running: true, lastActivity: "Drawing mockups", claudeAccount: { name: "A", chrome: false } });
    const b2 = t({ status: "backlog", order: 900, title: "Later" });
    const b1 = t({ status: "backlog", order: 100, title: "Sooner" });
    const s = snap([top, b2, b1]);
    expect(s.features[0]).toMatchObject({ id: top.id, column: "planning", account: "A", mood: "working", doing: "Drawing mockups" });
    expect(s.backlog).toEqual({ count: 2, items: [{ id: b1.id, title: "Sooner" }, { id: b2.id, title: "Later" }] });
    // Pinned cards first, as the board shows them (a look's `move` before a note means the place it shows).
    const pin = t({ status: "backlog", order: 5000, title: "Pinned", pinnedAt: "2026-12-14T00:00:00Z" });
    expect(snap([b2, b1, pin]).backlog.items.map((x) => x.title)).toEqual(["Pinned", "Sooner", "Later"]);
    const idle = snap([t({ main: true, status: "in_progress", statusAt: "2026-12-01T00:00:00Z" })]).features[0];
    expect(idle).toMatchObject({ account: null, doing: null });
  });

  test("needs you counts only this board's unsnoozed Inbox items", () => {
    const a = t({});
    const inbox = [...inboxOf("kanban", [a.id]), ...inboxOf("other", ["t_x"]), { ...inboxOf("kanban", ["t_s"])[0], snoozedUntil: "2026-12-15T00:00:00Z" }];
    const s = snap([a], inbox);
    expect(s.needsYou).toEqual({ count: 1, items: [{ id: a.id, title: `Q ${a.id}`, why: "Questions for you" }] });
  });

  test("every list is capped, and texts are cut", () => {
    const many = Array.from({ length: 40 }, () => t({ main: true, status: "in_progress", statusAt: "2026-12-01T00:00:00Z", title: "x".repeat(500) }));
    const tasks = Array.from({ length: 30 }, () => t({ tool: true, partOf: many[0].id, kind: "fix", status: "in_progress" }));
    const review = Array.from({ length: 30 }, () => t({ status: "review" }));
    const done = Array.from({ length: 30 }, () => t({ status: "done" }));
    const s = snap([...many, ...tasks, ...review, ...done], inboxOf("kanban", Array.from({ length: 30 }, (_, i) => `q${i}`)));
    expect(s.features.length).toBe(LIMITS.features);
    expect(s.featuresMore).toBe(40 - LIMITS.features);
    const withTasks = s.features.find((f) => f.id === many[0].id)!;
    expect(withTasks.tasks.length).toBe(LIMITS.tasks);
    expect(withTasks.tasksMore).toBe(30 - LIMITS.tasks);
    expect(s.review.items.length).toBe(LIMITS.items);
    expect(s.needsYou.items.length).toBe(LIMITS.items);
    expect(s.needsYou.count).toBe(30);
    expect(s.done.recent.length).toBe(LIMITS.recent);
    expect(s.features[0].title.length).toBe(LIMITS.text);
  });

  test("the newest shipped come from Done's first page: not the stray held ones, with live changes on top", () => {
    const at = (id: string, order: number, p: Record<string, unknown> = {}) => t({ id, order, status: "done", title: id, ...p });
    const page = Array.from({ length: 10 }, (_, i) => at(`d${i}`, i + 1));
    const recent = (held: Ticket[], newestDone: Ticket[] | null) =>
      buildSnapshot({ boardName: "kanban", tickets: held, doneUnloaded: 90, newestDone, inbox: [], board: "kanban", theme, claudeName: "Claude" }).done.recent.map((x) => x.title);
    const ids = page.map((x) => x.id);
    const stray = at("stray", 500);
    expect(recent([stray], null)).toEqual(["stray"]);
    expect(recent([stray], page)).toEqual(ids);
    // Just shipped, not in the page yet: on top. The held copy's title wins. Hidden tasks stay out.
    expect(recent([stray, at("new", 0), at("d1", 2, { title: "Renamed" }), at("task", 0.5, { tool: true })], page)).toEqual(["new", "d0", "Renamed", ...ids.slice(2, 9)]);
    // Left Done (or busy again): gone, and no stray ticket takes its place.
    expect(recent([stray, at("d9", 10, { status: "backlog" }), at("d3", 4, { main: true, stepsRunning: 1 })], page)).toEqual(ids.filter((x) => x !== "d9" && x !== "d3"));
    // A short page is the whole column; a pinned card comes first, as the column shows it.
    expect(recent([at("low", 50), at("pin", 60, { pinnedAt: "2026-12-14T00:00:00Z" })], page.slice(0, 2))).toEqual(["pin", "d0", "d1", "low"]);
  });

  test("kit 4: single tickets per column in board order (In progress, Queued, Planning), with counts; not features, tasks, hidden or other columns", () => {
    const feature = t({ main: true, status: "in_progress", statusAt: "2026-12-01T00:00:00Z" });
    const task = t({ tool: true, partOf: feature.id, status: "in_progress", running: true });
    const shownTask = t({ tool: true, showOnBoard: true, partOf: feature.id, status: "in_progress", running: true });
    const gathered = t({ main: false, partOf: feature.id, status: "planning" });
    const plan2 = t({ main: true, status: "planning", title: "Plan two", order: 9 });
    const plan = t({ main: true, status: "planning", title: "Plan it", order: 1, attention: { kind: "questions" } });
    const pinned = t({ main: true, status: "planning", title: "Pinned", order: 50, pinnedAt: "2026-12-01T00:00:00Z" });
    const queued = t({ main: true, status: "ready", title: "Queued one" });
    const asks = t({ main: true, status: "in_progress", title: "Asks" });
    const runs = t({ main: true, status: "in_progress", running: true, lastActivity: "Running bun test", claudeAccount: { name: "B", chrome: false }, title: "Runs" });
    const other = [t({ main: true, status: "backlog" }), t({ main: true, status: "review" }), t({ main: true, status: "done" })];
    const s = snap([feature, task, shownTask, gathered, plan2, plan, pinned, queued, asks, runs, ...other], inboxOf("kanban", [asks.id]));
    expect(s.solo.count).toBe(6);
    expect(s.solo.counts).toEqual({ planning: 3, queued: 1, in_progress: 2 });
    expect(s.solo.items.map((x) => [x.title, x.place, x.state, x.needsYou])).toEqual([
      ["Asks", "in_progress", "needs_you", true],
      ["Runs", "in_progress", "working", false],
      ["Queued one", "queued", "waiting", false],
      ["Pinned", "planning", "waiting", false],
      ["Plan it", "planning", "needs_you", true],
      ["Plan two", "planning", "waiting", false],
    ]);
    expect(s.solo.items[1]).toMatchObject({ account: "B", mood: "working", doing: "Running bun test" });
    expect(s.solo.items[0]).toMatchObject({ account: null, mood: "waiting", doing: null });
    // Capped per column, with the full counts: a full In progress doesn't push Planning out.
    const many = Array.from({ length: 30 }, (_, i) => t({ main: true, status: "in_progress", title: "y".repeat(500), order: i }));
    const m = snap([...many, t({ main: true, status: "planning", title: "Still here" })]).solo;
    expect(m.items.length).toBe(LIMITS.solo + 1);
    expect(m.counts.in_progress).toBe(30);
    expect(m.count).toBe(31);
    expect(m.items.at(-1)!.title).toBe("Still here");
    expect(m.items[0].title.length).toBe(LIMITS.text);
    expect(Object.keys(m.items[0]).sort()).toEqual(["account", "doing", "id", "mood", "needsYou", "place", "state", "title"]);
  });

  test("the snapshot carries only the kit's fields (no bodies, paths, sessions, costs or keys)", () => {
    const secret = t({ status: "in_progress", main: true, statusAt: "x", body: "BODY", worktree: "/w", sessionId: "S", costUsd: 3, resumeCommand: "claude -r S", prUrl: "https://x" });
    const text = JSON.stringify(snap([secret]));
    for (const s of ["BODY", "/w", "\"S\"", "claude -r", "https://x", "costUsd"]) expect(text).not.toContain(s);
    expect(Object.keys(snap([secret])).sort()).toEqual(["backlog", "board", "columns", "done", "features", "featuresMore", "kit", "limits", "needsYou", "review", "running", "sentAt", "solo", "theme", "type"]);
  });
});

describe("events", () => {
  test("none the first time; then runs starting and ending and new questions", () => {
    const a = t({ running: true }), b = t({});
    const first = diffEvents(null, [a, b], [], "kanban");
    expect(first.events).toEqual([]);
    const next = diffEvents(first.memory, [{ ...a, running: false }, { ...b, running: true }], inboxOf("kanban", [a.id]), "kanban", new Date("2026-12-14T10:00:00Z"));
    expect(next.events.map((e) => [e.event, e.id])).toEqual([["run-started", b.id], ["run-ended", a.id], ["question", a.id]]);
    expect(next.events[0]).toMatchObject({ type: "event", kit: KIT_VERSION, at: "2026-12-14T10:00:00.000Z" });
  });
});

describe("what a look may ask", () => {
  const exists = (id: string) => id === "t_1";
  test("ready, and open for ids that exist", () => {
    expect(readRequest({ type: "ready" }, exists)).toEqual({ type: "ready" });
    expect(readRequest({ type: "open", what: "ticket", id: "t_1" }, exists)).toEqual({ type: "open", what: "ticket", id: "t_1" });
    expect(readRequest({ type: "open", what: "chat", id: "t_1" }, exists)).toEqual({ type: "open", what: "chat", id: "t_1" });
    expect(readRequest({ type: "open", what: "inbox" }, exists)).toEqual({ type: "open", what: "inbox" });
  });
  test("kit 3: new, and move to Backlog, Planning or Queued for ids that exist", () => {
    const two = (id: string) => id === "t_1" || id === "t_2";
    expect(readRequest({ type: "new", title: "ignored" }, exists)).toEqual({ type: "new" });
    expect(readRequest({ type: "move", id: "t_1", to: "ready" }, two)).toEqual({ type: "move", id: "t_1", to: "ready", before: null });
    expect(readRequest({ type: "move", id: "t_1", to: "backlog", before: "t_2" }, two)).toEqual({ type: "move", id: "t_1", to: "backlog", before: "t_2" });
    expect(readRequest({ type: "move", id: "t_1", to: "planning", before: null }, two)).toEqual({ type: "move", id: "t_1", to: "planning", before: null });
    for (const m of [{ type: "move", id: "t_1", to: "in_progress" }, { type: "move", id: "t_1", to: "review" }, { type: "move", id: "t_1", to: "done" },
      { type: "move", id: "t_3", to: "ready" }, { type: "move", id: "t_1", to: "backlog", before: "t_3" }, { type: "move", id: "t_1", to: "backlog", before: "t_1" },
      { type: "move", id: "t_1", to: "backlog", before: 3 }, { type: "move", to: "ready" }, { type: "move", id: "t_1", to: "toString" }]) {
      expect(readRequest(m, two)).toBeNull();
    }
  });
  test("kit 5: a page of Done, a whole number from 1; recent holds 10", () => {
    expect(KIT_VERSION).toBe(5);
    expect(LIMITS.recent).toBe(10);
    expect(LIMITS.page).toBe(10);
    expect(readRequest({ type: "page", what: "done", page: 1 }, exists)).toEqual({ type: "page", what: "done", page: 1 });
    expect(readRequest({ type: "page", what: "done", page: 140, extra: "x" }, exists)).toEqual({ type: "page", what: "done", page: 140 });
    for (const m of [{ type: "page", what: "done" }, { type: "page", what: "done", page: 0 }, { type: "page", what: "done", page: -1 },
      { type: "page", what: "done", page: 2.5 }, { type: "page", what: "done", page: "2" }, { type: "page", what: "done", page: 1e9 },
      { type: "page", what: "done", page: Infinity }, { type: "page", what: "review", page: 1 }, { type: "page", page: 1 }]) {
      expect(readRequest(m, exists)).toBeNull();
    }
    expect(pageOffset(1)).toBe(0);
    expect(pageOffset(3)).toBe(20);
  });
  test("kit 5: the paged answer: items cut to a page, titles cut, feature marked, more when older pages follow", () => {
    const many = Array.from({ length: 12 }, (_, i) => t({ status: "done", title: "y".repeat(300), ...(i === 0 ? { main: true, statusAt: "2026-12-01T00:00:00Z" } : {}) }));
    const a = pagedAnswer(2, many, 35);
    expect(a).toMatchObject({ type: "paged", kit: KIT_VERSION, what: "done", page: 2, ok: true, why: null, total: 35, more: true });
    expect(a.items.length).toBe(LIMITS.page);
    expect(a.items[0]).toEqual({ id: many[0].id, title: "y".repeat(LIMITS.text), feature: true });
    expect(a.items[1].feature).toBe(false);
    expect(pagedAnswer(4, many.slice(0, 5), 35).more).toBe(false);
    expect(pagedRefused(null, "z".repeat(300))).toEqual({ type: "paged", kit: KIT_VERSION, what: "done", page: null, ok: false, why: "z".repeat(LIMITS.text), items: [], total: 0, more: false });
  });
  test("anything else is ignored", () => {
    for (const m of [null, "ready", [], { type: "open", what: "ticket", id: "t_2" }, { type: "open", what: "ticket", id: "../x" },
      { type: "open", what: "settings" }, { type: "move", id: "t_1", to: "done" }, { type: "move", id: "t_2", to: "ready" }, { type: "delete", id: "t_1" }, { type: "start", id: "t_1" },
      { type: "fetch", url: "/api/tickets" }, { type: "open", what: "ticket" }]) {
      expect(readRequest(m, exists)).toBeNull();
    }
  });
});

describe("the locked-down frame", () => {
  test("the policy shuts every network door", () => {
    for (const d of ["default-src 'none'", "connect-src 'none'", "frame-src 'none'", "child-src 'none'", "worker-src 'none'", "form-action 'none'",
      "img-src data: blob:", "object-src 'none'", "base-uri 'none'"]) expect(LOOK_CSP).toContain(d);
    expect(LOOK_CSP).not.toMatch(/https?:|\*|'self'/);
  });
  test("the policy comes first, before anything of the look's", () => {
    const doc = lookDocument("<!DOCTYPE html><script>evil()</script>");
    expect(doc.startsWith("<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\"")).toBe(true);
    expect(doc.indexOf("evil()")).toBeGreaterThan(doc.indexOf("Content-Security-Policy"));
    expect(doc.match(/<!doctype/gi)!.length).toBe(1);
  });
  test("the host frame holds the look in a sandboxed frame, its page escaped into one attribute", () => {
    const host = hostDocument(`"><script>parent.alert(1)</script><iframe src="https://x">`);
    expect(host.indexOf("Content-Security-Policy")).toBeLessThan(host.indexOf("<iframe"));
    expect(host).toContain(`<iframe id="look" sandbox="allow-scripts" allow="attribution-reporting 'none';`);
    expect(host).toContain(`title="Look" srcdoc="`);
    // The look's markup stays inside the attribute: no raw quote or tag of its own ends up in the host page.
    expect(host).not.toContain(`"><script>parent.alert`);
    expect(host.match(/<iframe/g)!.length).toBe(1);
    expect(host).not.toContain("allow-same-origin");
  });
  test("links and frames are renamed in a look's page text, whatever their case or prefix", () => {
    expect(cleanHtml(`<LINK rel=prerender href=x><link\nrel=prefetch><x:link/><iframe srcdoc=a></iframe><object></object><embed>`))
      .toBe(`<x-LINK rel=prerender href=x><x-link\nrel=prefetch><x:x-link/><x-iframe srcdoc=a></x-iframe><x-object></x-object><x-embed>`);
    expect(cleanHtml(`<linkx><p>link</p><a href="/link">`)).toBe(`<linkx><p>link</p><a href="/link">`);
    const doc = lookDocument(`<head><link rel="prerender" href="http://out/?d"></head><script>x.innerHTML='<link rel=prerender>'</script>`);
    expect(doc).not.toMatch(/<link[\s>]/i);
  });
  test("the prelude is valid script that hooks every way to make a link or a frame", () => {
    const script = lookDocument("").match(/<script>([\s\S]*?)<\/script>/)![1];
    expect(() => new Function(script)).not.toThrow();
    for (const hook of ['"createElement"', '"createElementNS"', '"innerHTML"', '"outerHTML"', '"insertAdjacentHTML"', '"setHTMLUnsafe"',
      '"parseFromString"', '"createContextualFragment"', '"execCommand"', '"write"', '"writeln"', '"XSLTProcessor"', "MutationObserver", '"define"', "RA=Reflect.apply", '"appendChild"', '"insertBefore"', '"replaceWith"', '"insertNode"', '"text/html"']) {
      expect(script).toContain(hook);
    }
    expect(lookDocument("")).toContain(`<meta http-equiv="x-dns-prefetch-control" content="off">`);
  });
  test("an open request is marked as a tap only by the host, once per tap", () => {
    const host = hostDocument("<p>look</p>");
    expect(host).toContain("navigator.userActivation");
    expect(host).toContain(`parent.postMessage({from:"look",data:d,tap:t,fresh:n},"*")`);
  });
});

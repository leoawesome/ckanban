import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import type { Status, Ticket } from "../../lib/api";

GlobalRegistrator.register();
afterAll(() => GlobalRegistrator.unregister());
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Board, useCollapsedColumns } = await import("./Board");
const { settled, until } = await import("../../lib/pageWait");

function Fixture({ tickets, query }: { tickets: Ticket[]; query: string }) {
  const { setColumnCollapsed, ...columns } = useCollapsedColumns();
  return createElement(Board, {
    ...columns, tickets, filtered: !!query,
    filter: query ? { key: query, all: tickets, doneMore: 0, clear() {} } : undefined,
    onOpen() {}, onAdd() {}, onMove() {}, onCollapse: setColumnCollapsed,
  });
}
let root: ReturnType<typeof createRoot> | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = "";
});

function show(key: string, ...statuses: Status[]) {
  if (!root) localStorage.setItem("ckanban.collapsedColumns", '["review","done"]');
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  const tickets = statuses.map((status, order) => ({
    status, order, id: status, title: status, body: "", createdAt: new Date().toISOString(),
  } as Ticket));
  flushSync(() => root!.render(createElement(Fixture, { tickets, query: key })));
}
const open = (id: string) => !!document.querySelector(".col-" + id + ":not(.collapsed)");
// A search settles 250 ms after the last key; then the page still has to draw what that changes.
const settle = () => settled(300);

test("desktop has Need me over In Progress in the middle, Planning over Backlog, and Done alone, also when they are empty", () => {
  const stacks = () => [...document.querySelectorAll(".bento-stack")].map((s) =>
    [...s.querySelectorAll(".column")].map((c) => /col-(\w+)/.exec(c.className)![1]));
  const places = [["planning", "backlog"], ["review", "in_progress"], ["done"]];
  show("", "backlog", "planning", "review");
  expect(stacks()).toEqual(places);
  show("");
  expect(stacks()).toEqual(places);
});

const card = (over: Partial<Ticket>) => ({ id: "one", title: "Ship", status: "review", order: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...over } as Ticket);
function draw(tickets: Ticket[], over: Partial<Parameters<typeof Board>[0]> = {}) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  flushSync(() => root!.render(createElement(Board, {
    tickets, collapsed: new Set<Status>(["done"]), temporary: null, usual: "claude", slug: "b",
    setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {}, onMove() {}, ...over,
  })));
  return document.querySelector<HTMLElement>(`[data-ticket="${tickets[0]?.id}"] .card`)!;
}
const said = (text: string) => ({ updatedAt: new Date().toISOString(), lastMessage: { role: "assistant", text, at: new Date().toISOString() } }) as Ticket["session"];

test("a Need me card says its status once: title, one update, then the teammate, the status and the button", () => {
  const since = new Date().toISOString();
  const el = draw([card({ outcome: "failed", session: said("The site sign-in expired."), attention: { kind: "failed", label: "Failed", since } as Ticket["attention"], desk: { who: "claude", state: "need" } as Ticket["desk"] })]);
  expect(el.querySelector(".card-foot")?.textContent).toBe("@claudeFailedSee why");
  expect(el.textContent!.match(/Failed|Got stuck/g)).toEqual(["Failed"]);
  expect(el.querySelector(".card-head .card-time")).not.toBeNull();
  expect(el.querySelector(".card-last")?.textContent).toContain("The site sign-in expired.");
  // A lost sign-in is the status, in place of Failed.
  const out = draw([card({ outcome: "failed", session: said("Not logged in"), attention: { kind: "failed", label: "Failed", since } as Ticket["attention"], desk: { who: "claude", state: "need" } as Ticket["desk"] })]);
  expect(out.querySelector(".card-state")?.textContent).toBe("Sign-in needed");
  expect(out.textContent).not.toContain("Failed");
  // Asked in words: the question itself shows, not only that there is one.
  const asked = draw([card({ status: "planning", session: said("Post it now or tomorrow?"), attention: { kind: "questions", label: "Needs your answer", since } as Ticket["attention"], desk: { who: "claude", state: "need" } as Ticket["desk"] })]);
  expect(asked.textContent).toContain("Post it now or tomorrow?");
  expect(asked.textContent).not.toContain("Needs your answer");
});

test("a working card has the step and the finish time in one line under its bar", () => {
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  const el = draw([card({ status: "in_progress", running: true, runStartedAt: at(-5), lastActivityAt: at(0), desk: { who: "claude", state: "working", step: true } as unknown as Ticket["desk"],
    runPlan: { at: at(-5), runStartedAt: at(-5), items: [{ text: "a", state: "done" }, { text: "b", state: "doing" }] } as unknown as Ticket["runPlan"],
    finishTime: { from: at(-5), by: at(10), late: at(20), guess: at(30) } as Ticket["finishTime"] })]);
  expect(el.querySelector(".time-bar + .card-foot .card-state")?.textContent).toBe("Step 2 of 2");
  expect(el.querySelector(".card-foot > .time-words")?.textContent).toStartWith("done by ");
  expect(el.querySelector(".time-bar")?.getAttribute("aria-valuetext")).toStartWith("usually done by ");
});

test("a ticket held by a restart says so in plain words", () => {
  const badge = draw([card({ id: "held", status: "ready" })], { restartPending: true }).querySelector(".badge.queued");
  expect(badge?.textContent).toBe("Waits for restart");
  expect(badge?.getAttribute("title")).toBe("The board restarts soon; this ticket starts right after");
});

test("a card says what its follow-up waits for, and what woke it while that run goes", () => {
  const at = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
  const waits = draw([card({ followUp: { dueAt: at(300), setAt: at(-5), note: "n", cancelOnReply: true, wait: { kind: "restart" } } })]);
  expect(waits.querySelector(".follow-up")?.textContent?.trim()).toBe("Waits for the board restart");
  const run = { status: "in_progress", running: true, runStartedAt: at(-1), lastActivityAt: at(0), desk: { who: "claude", state: "working" } as Ticket["desk"] } as const;
  const woke = draw([card({ ...run, lastActivity: "Checking the new version", followUpRun: { returnTo: "review", event: "The board restarted" } })]);
  expect(woke.querySelector(".activity-text")?.textContent).toBe("The board restarted. Checking the new version");
  const timed = draw([card({ ...run, lastActivity: "Checking the new version", followUpRun: { returnTo: "review" } })]);
  expect(timed.querySelector(".activity-text")?.textContent).toBe("Checking the new version");
});

test("Backlog and Done are rows: a face only for another teammate, and what needs attention still shows", () => {
  const face = () => document.querySelector(".sortable-card .card-face");
  expect(draw([card({ id: "row", status: "backlog", teammate: "claude", tags: ["ui"] })]).querySelector(".card-head")?.textContent).toBe("Ship#ui");
  expect(face()).toBeNull();
  draw([card({ id: "row", status: "backlog", teammate: "codex" })]);
  expect(face()?.getAttribute("aria-label")).toBe("@codex");
  expect(draw([card({ id: "row", status: "backlog", outcome: "stopped" })]).querySelector(".card-meta")?.textContent).toBe("Stopped");
  const working = draw([card({ id: "row", status: "backlog", teammate: "claude", running: true, desk: { who: "claude", state: "working" } as Ticket["desk"] })]);
  expect(working.querySelector(".card-foot")?.textContent).toBe("@claudeWorking");
  const done = draw([card({ id: "row", status: "done", teammate: "codex", tags: ["ui"], followUp: { dueAt: new Date(Date.now() + 3_600_000).toISOString(), note: "n" } as Ticket["followUp"] })]);
  expect(face()).toBeNull();
  expect(done.querySelector(".card-foot")).toBeNull();
  expect(done.textContent).not.toContain("Done");
  expect(done.querySelector(".card-tags")?.textContent).toBe("#ui");
  expect(done.querySelector(".follow-up")).not.toBeNull();
});

test("folded Done previews 5 tickets", () => {
  draw(Array.from({ length: 9 }, (_, i) => card({ id: `d${i}`, status: "done", order: i })));
  expect(document.querySelectorAll(".col-done .sortable-card").length).toBe(5);
  expect(document.querySelector(".tile-more")?.textContent).toBe("See all 9");
});

test("late Done matches open temporarily and clear restores the strip", async () => {
  show("whatsapp");
  await settle();
  expect(open("done")).toBe(false);
  show("whatsapp", "done");
  await settle();
  expect(open("done")).toBe(true);
  show("");
  expect(open("done")).toBe(false);
});

test("typing, zero and visible queue matches leave folded columns alone", async () => {
  show("w", "done");
  show("wrong");
  await settle();
  expect(open("done")).toBe(false);
  show("work", "ready", "done");
  await settle();
  expect(open("done")).toBe(false);
});

test("board order wins, manual collapse sticks through updates and only explicit edits persist", async () => {
  show("work", "done", "review");
  await settle();
  expect(open("review")).toBe(true);
  expect(open("done")).toBe(false);
  expect(JSON.parse(localStorage.getItem("ckanban.collapsedColumns")!)).toEqual(["review", "done"]);
  flushSync(() => document.querySelector<HTMLButtonElement>(".col-review .column-collapse")!.click());
  show("work", "done");
  await settle();
  expect(open("review")).toBe(false);
  expect(open("done")).toBe(false);
});

test("manual navigation while waiting wins", async () => {
  show("late");
  flushSync(() => document.querySelector<HTMLButtonElement>(".col-review .column-strip")!.click());
  show("late", "done");
  await settle();
  expect(open("done")).toBe(false);
  show("");
  expect(open("review")).toBe(true);
});

for (const status of ["in_progress", "done"] as const) {
  test(`${status} cards show only assigned tags under the title and follow edits`, () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    const render = (tags?: string[]) => {
      const ticket = { id: "one", title: "Ship", status, tags, suggestedTags: ["draft"] } as Ticket;
      flushSync(() => root!.render(createElement(Board, {
        tickets: [ticket], collapsed: new Set<Status>(), temporary: null,
        setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {}, onMove() {},
      })));
    };
    render(["urgent", "mobile"]);
    const card = document.querySelector('[data-ticket="one"]')!;
    const labels = () => Array.from(card.querySelectorAll(".card-title + .card-tags > span.tag-chip"), el => el.textContent);
    expect(labels()).toEqual(["#urgent", "#mobile"]);
    expect(card.textContent).not.toContain("#draft");
    render(["updated"]);
    expect(labels()).toEqual(["#updated"]);
    render([]);
    expect(card.querySelector(".card-tags")).toBeNull();
    render();
    expect(card.querySelector(".tag-chip")).toBeNull();
  });
}

test("Done says 20+ today while every loaded card finished today and more pages wait", () => {
  localStorage.setItem("ckanban.collapsedColumns", "[]");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const now = new Date().toISOString();
  const tickets = Array.from({ length: 20 }, (_, i) => ({ status: "done", order: i, id: `d${i}`, title: `d${i}`, body: "", createdAt: now, updatedAt: now } as Ticket));
  function Paged({ more }: { more: number }) {
    const { setColumnCollapsed, ...columns } = useCollapsedColumns();
    return createElement(Board, { ...columns, tickets, onOpen() {}, onAdd() {}, onMove() {}, onCollapse: setColumnCollapsed, done: { more, loading: false, loadMore() {} } });
  }
  flushSync(() => root!.render(createElement(Paged, { more: 4 })));
  expect(document.querySelector(".col-done .tile-hint")?.textContent).toBe("20+ today");
  flushSync(() => root!.render(createElement(Paged, { more: 0 })));
  expect(document.querySelector(".col-done .tile-hint")?.textContent).toBe("20 today");
});

test("Done's count for today leaves out a ticket finished earlier and only changed today", () => {
  localStorage.setItem("ckanban.collapsedColumns", "[]");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const now = new Date().toISOString();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const done = (id: string, doneAt?: string | null, updatedAt = now) => ({ status: "done", order: 0, id, title: id, body: "", createdAt: yesterday, updatedAt, doneAt } as Ticket);
  const hint = (tickets: Ticket[]) => {
    flushSync(() => root!.render(createElement(Board, {
      tickets, collapsed: new Set<Status>(), temporary: null, setTemporary() {}, onCollapse() {}, onOpen() {}, onAdd() {}, onMove() {},
    })));
    return document.querySelector(".col-done .tile-hint")?.textContent;
  };
  expect(hint([done("today", now), done("edited", yesterday), done("no date"), done("old", null, yesterday)])).toBe("2 today");
  expect(hint([done("edited", yesterday)])).toBe("Finished");
});

test("a search folds tiles with no match to their header and brings the first match into view, focus staying in the field", async () => {
  const field = document.body.appendChild(document.createElement("input"));
  field.focus();
  const seen: Element[] = [];
  const original = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function (this: Element) { seen.push(this); };
  try {
    show("check", "backlog");
    await until(() => seen.length > 0);
    await settle();
    expect(document.querySelector(".col-in_progress.no-match")).not.toBeNull();
    // Nothing works among the matches, so it doesn't say so.
    expect(document.querySelector(".col-in_progress .count")!.textContent).toBe("0");
    expect(document.querySelector(".col-in_progress .tile-hint")).toBeNull();
    expect(document.querySelector(".col-in_progress .column-body")).toBeNull();
    expect(document.querySelector(".col-backlog.no-match")).toBeNull();
    expect(seen.length).toBe(1);
    expect(seen[0].closest(".col-backlog")).not.toBeNull();
    expect(document.activeElement).toBe(field);
    // Nothing matches anywhere: every tile folds (App's row over the board says it; Need me was folded already).
    show("nothing");
    await settle();
    expect(document.querySelectorAll(".column.no-match")).toHaveLength(4);
    expect(document.querySelector(".column-body")).toBeNull();
    expect(document.body.textContent).not.toContain("No matching tickets");
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

test("a board refresh cannot leave invisible moved notices taking up space in Need me", async () => {
  localStorage.setItem("ckanban.collapsedColumns", "[]");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (status: Status) => flushSync(() => root!.render(createElement(Fixture, {
    tickets: [{ id: "one", title: "Moving", status, order: 1, createdAt: new Date().toISOString() } as Ticket],
    query: "",
  })));
  render("review");
  render("planning");
  render("planning");
  await until(() => document.querySelector(".need-trace"));
  await until(() => !document.querySelector(".need-trace"));
});

test("empty Need me is one calm row, and folds to it only after its last card's leave has played", async () => {
  localStorage.setItem("ckanban.collapsedColumns", "[]");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (status: Status | null, query = "") => flushSync(() => root!.render(createElement(Fixture, {
    tickets: status ? [{ id: "one", title: "Waiting", status, order: 1, createdAt: new Date().toISOString() } as Ticket] : [],
    query,
  })));
  const row = () => document.querySelector(".col-review.need-clear [role=status]");
  render(null);
  expect(row()?.textContent).toBe("Nothing needs youAll clear");
  expect(document.querySelector(".col-review .tile-count")).toBeNull();
  render("review");
  expect(row()).toBeNull();
  expect(document.querySelector(".col-review .tile-count")?.textContent).toBe("1");
  // Marked Done: the full tile stays while the card's shipping moment plays, with no big empty block, then folds.
  render("done");
  expect(row()).toBeNull();
  expect(document.querySelector(".col-review .tile-count")?.textContent).toBe("0");
  expect(document.querySelector(".col-review .column-body")?.textContent).toBe("");
  await until(row);
  // A search with no match in Need me keeps saying so.
  render("done", "zzz");
  expect(row()).toBeNull();
});

test("a working card that waits for you is said in words, and the calm row above doesn't say that nothing does", () => {
  const working = (over: Partial<Ticket> = {}) => card({ status: "in_progress", running: true, ...over });
  const waits = { kind: "questions", label: "Send to Ann?", since: new Date().toISOString() } as Ticket["attention"];
  const head = () => document.querySelector(".col-in_progress .column-head")!;
  const calm = () => document.querySelector(".need-clear .need-clear-row")!.textContent;
  draw([working()]);
  expect(head().querySelector(".count")!.textContent).toBe("1");
  expect(head().querySelector(".tile-hint")!.textContent).toBe("working now");
  expect(calm()).toBe("Nothing needs youAll clear");
  draw([working({ attention: waits })]);
  expect(head().querySelector(".count")!.textContent).toBe("1");
  expect(head().querySelector(".tile-hint")!.textContent).toBe("1 waits for you");
  expect(calm()).toBe("Nothing else needs you");
  draw([working({ attention: waits }), working({ id: "two", attention: waits }), card({ id: "three", status: "ready" })]);
  expect(head().querySelector(".tile-hint")!.textContent).toBe("2 wait for you, +1 queued");
});

test("a running card that waits for you has the chip and the button it has in Need me; a stalled run keeps its own", () => {
  const opened: string[] = [];
  const since = new Date().toISOString();
  const send = { sendCards: [{ state: "waiting", to: "Ann", where: "Slack", text: "Hi Ann" }], attention: { kind: "questions", label: "Send to Ann?", since } } as unknown as Partial<Ticket>;
  const works = { running: true, runStartedAt: since, lastActivityAt: since, desk: { who: "claude", state: "working", step: 1 }, runPlan: { at: since, runStartedAt: since, items: [{ text: "Ask", state: "doing" }, { text: "Write", state: "todo" }] } } as unknown as Partial<Ticket>;
  for (const status of ["in_progress", "planning"] as Status[]) {
    const el = draw([card({ status, ...works, ...send })], { onAnswer: (id: string) => opened.push(id) });
    expect(el.closest(".column")!.classList.contains(`col-${status}`)).toBe(true);
    expect(el.querySelector(".card-foot")!.textContent).toBe("@claudeSend?Check");
    expect(el.querySelector(".card-message")!.textContent).toBe("To Ann on Slack: Hi Ann");
    el.querySelector<HTMLButtonElement>(".card-act")!.click();
  }
  expect(opened).toEqual(["one", "one"]);
  const quiet = draw([card({ status: "in_progress", ...works, stalled: { at: since, minutes: 25 }, attention: { kind: "stalled", label: "Stalled", since } as Ticket["attention"] })]);
  expect(quiet.querySelector(".card-foot")!.textContent).toBe("@claudeQuiet for 25 minRestart");
  // Nothing waits: the step, and no button.
  expect(draw([card({ status: "in_progress", ...works })]).querySelector(".card-foot")!.textContent).toBe("@claudeStep 1 of 2");
});

test("the calm row never says All clear while a card in another tile waits for you", () => {
  const waits = { kind: "questions", label: "Send to Ann?", since: new Date().toISOString() } as Ticket["attention"];
  const calm = () => document.querySelector(".need-clear .need-clear-row")!.textContent;
  for (const status of ["planning", "backlog", "in_progress"] as Status[]) {
    draw([card({ status, running: true, attention: waits })]);
    expect(calm()).toBe("Nothing else needs you");
  }
  draw([card({ status: "planning", running: true })]);
  expect(calm()).toBe("Nothing needs youAll clear");
});

test("a ticket resting at the limit says Resting in In Progress, with no button", () => {
  const rest = card({ id: "rests", outcome: "limit", limit: { auto: true, at: "", message: "", resetAt: new Date(Date.now() + 3600_000).toISOString() }, desk: { who: "claude", state: "rest", byItself: true, restsTill: new Date(Date.now() + 3600_000).toISOString() } as unknown as Ticket["desk"] });
  const head = () => document.querySelector(".col-in_progress .tile-hint")!.textContent;
  const el = draw([rest]);
  expect(el.closest(".column")!.classList.contains("col-in_progress")).toBe(true);
  expect(el.querySelector(".card-state")!.textContent).toMatch(/^Resting · till /);
  expect(el.querySelector(".card-act")).toBeNull();
  expect(el.textContent).not.toMatch(/Mark done|D done/);
  // Nothing works in the tile, so its head doesn't say so.
  expect(head()).toBe("1 resting");
  draw([rest, card({ id: "two", status: "in_progress", running: true })]);
  expect(head()).toBe("1 resting");
});

test("empty In Progress says Nothing else running, without a 0, while a card in Need me works", () => {
  const row = () => document.querySelector(".run-clear .need-clear-row")!.textContent;
  const asks = { kind: "questions", label: "Needs your answer", since: new Date().toISOString() } as Ticket["attention"];
  draw([card({ main: true, familyWorking: 2, attention: asks })]);
  expect(row()).toBe("Nothing else runningIn Progress");
  // While its plan runs the feature's own status is In Progress; the question keeps its card in Need me.
  draw([card({ status: "in_progress", main: true, familyWorking: 2, attention: asks })]);
  expect(row()).toBe("Nothing else runningIn Progress");
  draw([card({ running: true })]);
  expect(row()).toBe("Nothing else runningIn Progress");
  draw([card({ attention: asks })]);
  expect(row()).toBe("0Nothing runningIn Progress");
});

test("empty In Progress is one calm blue row that stays a drop target, and a started card brings back the full tile", async () => {
  localStorage.setItem("ckanban.collapsedColumns", "[]");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (status: Status | null, query = "") => flushSync(() => root!.render(createElement(Fixture, {
    tickets: status ? [{ id: "one", title: "Work", status, order: 1, createdAt: new Date().toISOString() } as Ticket] : [],
    query,
  })));
  const row = () => document.querySelector(".col-in_progress.run-clear [role=status]");
  render(null);
  expect(row()?.textContent).toBe("0Nothing runningIn Progress");
  // The big empty hint is gone with it.
  expect(document.querySelector(".col-in_progress .column-drop-hint")).toBeNull();
  render("in_progress");
  expect(row()).toBeNull();
  expect(document.querySelector(".col-in_progress .tile-count")?.textContent).toBe("1");
  render("ready");
  expect(row()).toBeNull();
  // Finished: the full tile stays (header only) while its shipping moment plays, then folds.
  render("done");
  expect(row()).toBeNull();
  expect(document.querySelector(".col-in_progress .column-body")?.textContent).toBe("");
  await until(row);
  // Under a search it folds to its header like the others, not to the calm row.
  render("done", "zzz");
  expect(row()).toBeNull();
});

const inDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(10, 0, 0, 0); return d.toISOString(); };
const track = (over: Partial<Ticket>) => card({ status: "planning", outcome: "needs_input", session: said("Sent. Waiting for the refund."), desk: { who: "claude", state: "need" }, tracking: { on: true, since: "2026-12-22T00:00:00.000Z" }, ...over } as Partial<Ticket>);
const trackHead = () => document.querySelector<HTMLButtonElement>(".col-tracking .track-head");

test("tracked cards have a folded row of their own under In Progress; open, Bring back is their one button", () => {
  localStorage.removeItem("ckanban.trackingOpen");
  const sent: unknown[] = [];
  const over = { onTrack: (id: string, on: boolean) => sent.push([id, on]) };
  const tickets = [track({ id: "late", title: "No date" }), track({ id: "one", status: "review", followUp: { dueAt: inDays(1), note: "n" } as Ticket["followUp"] })];
  draw([card({ status: "planning" })], over);
  expect(trackHead()).toBeNull();
  draw(tickets, over);
  expect([...document.querySelectorAll(".bento-stack")][1].lastElementChild?.className).toContain("col-tracking");
  expect(trackHead()?.getAttribute("aria-expanded")).toBe("false");
  expect(trackHead()?.textContent).toBe("Tracking2next check tomorrow 10:00");
  expect(document.querySelector(".sortable-card")).toBeNull();
  flushSync(() => trackHead()!.click());
  expect([...document.querySelectorAll<HTMLElement>(".col-tracking .sortable-card")].map((c) => c.dataset.ticket)).toEqual(["one", "late"]);
  const first = document.querySelector<HTMLElement>('[data-ticket="one"]')!;
  expect(first.querySelector(".follow-up")?.textContent).toContain("tomorrow 10:00");
  expect([...first.querySelectorAll(".card-act")].map((b) => b.textContent)).toEqual(["Bring back"]);
  // It asks for nothing, so no "Review" or "Needs your input".
  expect(first.querySelector(".card-state, .need-kind, .card-meta")?.outerHTML).toBeUndefined();
  expect(first.querySelector(".card-foot")?.textContent).toBe("@claude Follows up tomorrow 10:00Bring back");
  flushSync(() => first.querySelector<HTMLButtonElement>(".card-act")!.click());
  expect(sent).toEqual([["one", false]]);
  // The next visit finds it open.
  expect(localStorage.getItem("ckanban.trackingOpen")).toBe("1");
});

test("a search that matches a tracked card opens the row until it is cleared", async () => {
  localStorage.setItem("ckanban.trackingOpen", "0");
  localStorage.setItem("ckanban.collapsedColumns", "[]");
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (query: string) => flushSync(() => root!.render(createElement(Fixture, { tickets: [track({})], query })));
  const isOpen = () => trackHead()?.getAttribute("aria-expanded");
  render("");
  expect(isOpen()).toBe("false");
  render("ship");
  expect(isOpen()).toBe("true");
  flushSync(() => trackHead()!.click());
  expect(isOpen()).toBe("false");
  render("shi");
  expect(isOpen()).toBe("true");
  render("");
  expect(isOpen()).toBe("false");
  await settled();
});

test("a card a teammate puts on Tracking only leaves a trace in Need me; the user's own switch leaves none", async () => {
  const asking = card({ attention: { kind: "review", label: "Review", since: new Date().toISOString() } as Ticket["attention"] });
  draw([asking]);
  draw([track({})]);
  await until(() => document.querySelector(".need-trace"));
  expect(document.querySelector(".need-trace")?.textContent).toBe("Ship moved to Tracking");
  root!.unmount(); root = undefined;
  const { noteOwnAction } = await import("../helper/sounds");
  draw([asking]);
  noteOwnAction("b/one");
  draw([track({})]);
  await settled();
  expect(document.querySelector(".need-trace")).toBeNull();
});

test("folded Done asks for its first cards once per board: after a switch, back again, and past a board with nothing finished", () => {
  let asked: string[] = [];
  const at = (slug: string, more: number, o: { loading?: boolean; tickets?: Ticket[] } = {}) => draw(o.tickets ?? [card({})], {
    slug, loading: o.loading ?? false, done: { more, loading: false, loadMore: () => asked.push(slug) },
  });
  /** As App switches: the new board loads first (nothing held), then its open tickets and Done's count arrive. */
  const go = (slug: string, more: number) => {
    asked = [];
    at(slug, 0, { loading: true });
    at(slug, more);
    at(slug, more);
    return asked;
  };
  expect(go("bakery", 30)).toEqual(["bakery"]);
  expect(go("flowers", 12)).toEqual(["flowers"]);
  expect(go("bakery", 30)).toEqual(["bakery"]);
  expect(go("empty", 0)).toEqual([]);
  expect(go("bakery", 30)).toEqual(["bakery"]);
});

const nap = (id: string, kind: string, until: string, over: Partial<Ticket> = {}) => card({ id, title: id, attention: null, snoozed: { attention: { kind, label: "Blocked", since: "2026-12-22T00:00:00.000Z" }, until } as Ticket["snoozed"], ...over } as Partial<Ticket>);
const inHours = (n: number) => new Date(Date.now() + n * 3600_000 + 60_000).toISOString();

test("snoozed cards rest in the Tracking row, say until when, and Unsnooze is their one button", () => {
  localStorage.setItem("ckanban.trackingOpen", "1");
  const sent: unknown[] = [];
  const over = { onTrack: (id: string, on: boolean) => sent.push([id, on]) };
  draw([nap("ask", "blocked", inHours(5), { outcome: "blocked" })], over);
  expect(trackHead()?.textContent).toBe("Tracking11 snoozed, back in 5h");
  expect(document.querySelector(".col-review .sortable-card")).toBeNull();
  const one = document.querySelector<HTMLElement>('.col-tracking [data-ticket="ask"]')!;
  expect(one.querySelector(".card-state")?.textContent).toBe("Snoozed · back in 5h");
  expect(one.querySelector(".need-kind, .card-meta")).toBeNull();
  expect([...one.querySelectorAll(".card-act")].map((b) => b.textContent)).toEqual(["Unsnooze"]);
  flushSync(() => one.querySelector<HTMLButtonElement>(".card-act")!.click());
  expect(sent).toEqual([["ask", false]]);
  // On Tracking only too: Tracking's own text and button.
  draw([nap("ask", "blocked", inHours(5)), nap("both", "review", "9999-12-31T23:59:59.000Z", { tracking: { on: true, since: "2026-12-22T00:00:00.000Z" }, followUp: { dueAt: inDays(1), note: "n" } as Ticket["followUp"] })], over);
  expect(trackHead()?.textContent).toBe("Tracking21 snoozed · next check tomorrow 10:00");
  const both = document.querySelector<HTMLElement>('[data-ticket="both"]')!;
  expect(both.querySelector(".card-act")?.textContent).toBe("Bring back");
  expect(both.textContent).not.toContain("Snoozed");
});

/** One board from its first draw to its answer, as App draws it; `load` leaves it loading. */
const boardOf = (slug: string, tickets: Ticket[] | null) => draw(tickets ?? [], { slug, loading: !tickets });
const quietTiles = () => ["review", "in_progress"].filter((id) => document.querySelector(`.col-${id}.calm-clear .quiet-wait`));
const cardsIn = (id: string) => document.querySelectorAll(`.col-${id} .skeleton-card`).length;
const ask = card({ id: "ask", attention: { kind: "review", label: "Review", since: new Date().toISOString() } as Ticket["attention"] });
const runs = card({ id: "runs", status: "in_progress", running: true });
const leave = () => { root?.unmount(); root = undefined; document.body.innerHTML = ""; };

test("while a board loads, a tile that was empty when last seen keeps its low row, in grey and without words", () => {
  localStorage.clear();
  // Never seen: as ever.
  boardOf("shop", null);
  expect([quietTiles(), cardsIn("review"), cardsIn("in_progress")]).toEqual([[], 2, 2]);
  boardOf("shop", []);
  leave();
  boardOf("shop", null);
  expect([quietTiles(), cardsIn("review"), cardsIn("in_progress")]).toEqual([["review", "in_progress"], 0, 0]);
  const tile = document.querySelector<HTMLElement>(".col-review")!;
  expect([tile.textContent, tile.getAttribute("aria-label"), tile.getAttribute("aria-busy"), tile.querySelector("svg, [role=status]")]).toEqual(["", "Need me", "true", null]);
  // The answer: the row says it, at once.
  boardOf("shop", []);
  expect(document.querySelector(".col-review")!.textContent).toBe("Nothing needs youAll clear");
  expect(document.querySelector(".quiet-wait")).toBeNull();
  // Work came: its cards.
  leave();
  boardOf("shop", null);
  boardOf("shop", [ask]);
  expect(document.querySelector('.col-review [data-ticket="ask"]')).not.toBeNull();
  // One of the two empty, each on its own; also when the tile is folded.
  leave();
  draw([], { slug: "shop", loading: true, collapsed: new Set<Status>(["in_progress", "review", "done"]) });
  expect(quietTiles()).toEqual(["in_progress"]);
  boardOf("shop", [runs]);
  leave();
  boardOf("shop", null);
  expect([quietTiles(), cardsIn("review"), cardsIn("in_progress")]).toEqual([["review"], 0, 2]);
});

test("each board remembers its own quiet tiles, also right after another board's cards", () => {
  localStorage.clear();
  boardOf("calm", []);
  boardOf("busy", null);
  boardOf("busy", [ask, runs]);
  // App's first draw of the other board still has the old one's cards.
  draw([ask, runs], { slug: "calm", loading: true });
  boardOf("calm", null);
  expect(quietTiles()).toEqual(["review", "in_progress"]);
  // No full tile in between, as when a last card has just left.
  boardOf("calm", []);
  expect(document.querySelectorAll(".calm-clear").length).toBe(2);
  boardOf("busy", null);
  expect(quietTiles()).toEqual([]);
});

test("a queued ticket keeps In Progress from counting as empty, and a search or a load without an answer changes nothing", () => {
  localStorage.clear();
  boardOf("shop", [card({ id: "next", status: "ready" }), ask]);
  const filter = { key: "x", all: [ask], doneMore: 0, clear() {} };
  draw([], { slug: "shop", filtered: true, filter });
  boardOf("shop", null);
  expect(quietTiles()).toEqual([]);
  boardOf("shop", []);
  boardOf("shop", null);
  leave();
  boardOf("shop", null);
  expect(quietTiles()).toEqual(["review", "in_progress"]);
  // Under a search an empty tile is never its calm row.
  draw([], { slug: "shop", loading: true, filtered: true, filter });
  expect(quietTiles()).toEqual([]);
});

test("a device that can't keep or read the quiet tiles draws the board as before", () => {
  for (const saved of ["{", "null", "7", '["review"]', '{"shop":"review"}', '{"shop":{}}', '{"shop":[7]}']) {
    localStorage.setItem("ckanban.quietTiles", saved);
    boardOf("shop", null);
    expect([quietTiles(), cardsIn("review")]).toEqual([[], 2]);
    boardOf("shop", []);
    leave();
  }
  const real = globalThis.localStorage;
  const none = () => { throw new Error("denied"); };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: none, setItem: none } });
  try {
    boardOf("shop", []);
    boardOf("shop", null);
    expect([quietTiles(), cardsIn("review")]).toEqual([[], 2]);
  } finally {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: real });
  }
});

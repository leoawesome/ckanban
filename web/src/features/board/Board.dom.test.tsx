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

test("desktop tiles run in the order work moves, with Planning right above Backlog", () => {
  show("", "backlog", "planning", "review");
  const stacks = [...document.querySelectorAll(".bento-stack")].map((s) =>
    [...s.querySelectorAll(".column")].map((c) => /col-(\w+)/.exec(c.className)![1]));
  expect(stacks).toEqual([["planning", "backlog"], ["in_progress"], ["review", "done"]]);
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
    expect(document.querySelector(".col-in_progress .column-body")).toBeNull();
    expect(document.querySelector(".col-backlog.no-match")).toBeNull();
    expect(seen.length).toBe(1);
    expect(seen[0].closest(".col-backlog")).not.toBeNull();
    expect(document.activeElement).toBe(field);
    // Nothing matches anywhere: every tile keeps saying so.
    show("nothing");
    await settle();
    expect(document.querySelector(".no-match")).toBeNull();
    expect(document.querySelector(".col-in_progress")?.textContent).toContain("No matching tickets");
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
  // A search keeps the full tile with its "No matching tickets".
  render("done", "zzz");
  expect(row()).toBeNull();
});

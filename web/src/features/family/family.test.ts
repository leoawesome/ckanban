// Ticket families: "part of" links, the family tree and the New ticket feature choice.
// The server side (parent suggestions, linking over HTTP, get_family) is the Rust binary now and is tested there.
import { expect, test } from "bun:test";
import { afterWords, familyNearby, needsFirst, newestFirst, partOfFor, familyOf, parentLink, wouldLoop, familyState, shownState, tallyOf, type FamilyTicket } from "./family";

const at = (n: number) => `2026-10-${String(n).padStart(2, "0")}T00:00:00.000Z`;
const tk = (id: string, n: number, links: Partial<FamilyTicket> = {}): FamilyTicket => ({ id, title: id.toUpperCase(), status: "backlog", createdAt: at(n), ...links });

test("parentLink: part of wins over a plan; chat-made links say so", () => {
  expect(parentLink({ partOf: "a", parentId: "c" })).toEqual({ id: "a", how: "linked" });
  expect(parentLink({ partOf: "a", partOfVia: "chat" })).toEqual({ id: "a", how: "chat" });
  expect(parentLink({ parentId: "c" })).toEqual({ id: "c", how: "plan" });
  expect(parentLink({})).toBeNull();
});

test("familyOf: the whole family from the top ticket down over every link kind, from any member", () => {
  const tickets = [
    tk("top", 1),
    tk("map", 3, { partOf: "top" }),
    tk("audit", 2, { partOf: "top", partOfVia: "chat" }),
    tk("sched", 4, { partOf: "top" }),
    tk("discuss", 5, { partOf: "sched" }),
    tk("child", 6, { parentId: "discuss" }),
    tk("other", 7),
  ];
  const rows = familyOf(tickets, "child");
  expect(rows.map((r) => [r.ticket.id, r.depth, r.how])).toEqual([
    ["top", 0, null], ["audit", 1, "chat"], ["map", 1, "linked"], ["sched", 1, "linked"], ["discuss", 2, "linked"], ["child", 3, "plan"],
  ]);
  expect(familyOf(tickets, "top").map((r) => r.ticket.id)).toEqual(rows.map((r) => r.ticket.id));
  expect(familyOf(tickets, "other").map((r) => r.ticket.id)).toEqual(["other"]);
  expect(familyOf(tickets, "gone")).toEqual([]);
});

test("familyOf: a deleted parent leaves its children at the top; a loop in old data doesn't hang", () => {
  expect(familyOf([tk("a", 1, { partOf: "deleted" }), tk("b", 2, { partOf: "a" })], "b").map((r) => r.ticket.id)).toEqual(["a", "b"]);
  const loop = [tk("a", 1, { partOf: "b" }), tk("b", 2, { partOf: "a" })];
  expect(familyOf(loop, "a").length).toBeLessThanOrEqual(2);
});

test("familyNearby: parents up to the top, the ticket and its own children", () => {
  const tickets = [
    tk("top", 1), tk("a", 2, { partOf: "top" }), tk("a1", 3, { partOf: "a" }), tk("b", 4, { partOf: "top" }),
    tk("me", 5, { partOf: "b" }), tk("k1", 6, { partOf: "me" }), tk("g1", 7, { partOf: "k1" }), tk("k2", 8, { partOf: "me" }), tk("c", 9, { partOf: "top" }),
  ];
  expect(familyNearby(familyOf(tickets, "me"), "me").map((r) => r.ticket.id)).toEqual(["top", "b", "me", "k1", "k2"]);
  expect(familyNearby(familyOf(tickets, "top"), "top").map((r) => r.ticket.id)).toEqual(["top", "a", "b", "c"]);
});

test("wouldLoop: a ticket can't go under itself or anything below it", () => {
  const tickets = [tk("a", 1), tk("b", 2, { partOf: "a" }), tk("c", 3, { partOf: "b" }), tk("d", 4)];
  expect(wouldLoop(tickets, "a", "c")).toBe(true);
  expect(wouldLoop(tickets, "a", "a")).toBe(true);
  expect(wouldLoop(tickets, "c", "a")).toBe(false);
  expect(wouldLoop(tickets, "a", "d")).toBe(false);
});

test("partOfFor: a new ticket stays on its own until the user picks a feature that is still open", () => {
  const open = ["t_a", "t_b"];
  expect(partOfFor("own", "", "", open)).toBeUndefined();
  expect(partOfFor("own", "t_a", "t_b", open)).toBeUndefined();
  expect(partOfFor("other", "", "", open)).toBeUndefined();
  expect(partOfFor("other", "", "t_b", open)).toBe("t_b");
  // "add" keeps the id tapped, whatever the suggestion turns into later.
  expect(partOfFor("add", "t_a", "", open)).toBe("t_a");
  // The picked feature closed: nothing is sent.
  expect(partOfFor("add", "t_a", "", ["t_b"])).toBeUndefined();
  expect(partOfFor("other", "", "t_b", ["t_a"])).toBeUndefined();
});

test("newestFirst keeps the top ticket first and lists each ticket's children newest first", () => {
  const r = (id: string, depth: number) => ({ ticket: { id } as any, depth, how: null });
  const out = newestFirst([r("top", 0), r("a", 1), r("a1", 2), r("a2", 2), r("b", 1), r("c", 1), r("c1", 2)] as any);
  expect(out.map((x) => x.ticket.id)).toEqual(["top", "c", "c1", "b", "a", "a2", "a1"]);
});

test("needsFirst: needs you, working, waiting, done under each parent; children stay with it and equal states keep their order", () => {
  const states: Record<string, any> = { w1: "waiting", g: "working", g1: "done", g2: "waiting", g3: "failed", g4: "working", r: "in_review", w2: "paused", a: "needs_you", p: "problem", k: "working" };
  const rows = ([["w1", 1], ["p", 1], ["g", 1], ["g1", 2], ["g2", 2], ["g3", 2], ["g4", 2], ["r", 1], ["w2", 1], ["a", 1], ["k", 1]] as const)
    .map(([id, depth]) => ({ ticket: { id } as any, depth, how: null }));
  expect(needsFirst(rows as any, (x) => states[x.ticket.id]).map((x) => x.ticket.id))
    .toEqual(["r", "a", "g", "g3", "g4", "g2", "g1", "k", "w1", "w2", "p"]);
  expect(needsFirst([], () => "done")).toEqual([]);
});

/** Rows as the Tasks tab gives them: newest first, made in the order of the list; "w…" waits, else it works. */
const waits = (...made: [id: string, depth: number, more?: object][]) => {
  const rows = made.map(([id, depth, more], i) => ({ ticket: { id, title: id, createdAt: `2026-12-24T10:00:${String(i).padStart(2, "0")}Z`, ...more } as any, depth, how: null }));
  return needsFirst(newestFirst([{ ticket: { id: "top" } as any, depth: 0, how: null }, ...rows]).slice(1), (r) => (r.ticket.id.startsWith("w") ? "waiting" : "working")).map((r) => r.ticket.id).join(" ");
};

test("waiting tasks stand in the order they will run", () => {
  // Oldest first, below what works (which keeps the newest on top).
  expect(waits(["w1", 1], ["k1", 1], ["w2", 1], ["k2", 1], ["w3", 1])).toBe("k2 k1 w1 w2 w3");
  // A task made later that runs first, named by its id or its plan's short name; a chain; an unknown name is ignored.
  expect(waits(["w1", 1, { dependsOn: ["w3"] }], ["w2", 1], ["w3", 1])).toBe("w3 w1 w2");
  expect(waits(["w1", 1, { dependsOn: ["test"] }], ["w2", 1, { planKey: "build" }], ["w3", 1, { planKey: "test", dependsOn: ["build", "gone"] }])).toBe("w2 w3 w1");
  // Inside a group too, by itself; two that wait for each other (old data) both stay.
  expect(waits(["g", 1], ["w1", 2, { dependsOn: ["w2"] }], ["w2", 2, { dependsOn: ["w1"] }], ["w3", 1])).toBe("g w2 w1 w3");
  // Made at the same moment: still the order they were made in.
  expect(waits(["w1", 1, { createdAt: "x" }], ["w2", 1, { createdAt: "x" }])).toBe("w1 w2");
});

test("a waiting task says after what", () => {
  expect(afterWords([])).toBe("Waiting");
  expect(afterWords([{ title: "Bake it" }])).toBe("After Bake it");
  expect(afterWords([{ title: "a" }, { title: "b" }, { title: "c" }])).toBe("After 3 tasks");
});

test("a task stopped by hand says Stopped; its state and the count stay as they were", () => {
  const stopped = { id: "a", status: "review", outcome: "stopped" } as any;
  const ready = { id: "b", status: "review", outcome: "done" } as any;
  expect(shownState(familyState(stopped), stopped)).toBe("Stopped");
  expect(shownState(familyState(ready), ready)).toBe("Ready for review");
  // Its question or a later run says more than the old stop.
  expect(shownState("needs_you", stopped)).toBe("Needs you");
  expect(shownState("working", stopped)).toBe("Working");
  expect(familyState(stopped)).toBe("in_review");
  expect(tallyOf([stopped, ready, { id: "c", status: "done" } as any])).toEqual({ done: 1, total: 3 });
});

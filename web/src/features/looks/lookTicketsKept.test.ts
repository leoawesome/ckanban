import { expect, test } from "bun:test";
import { finished, KEEP, parseKept, withKept, type KeptLookTicket } from "./lookTicketsKept";

const e = (id: string, p: Partial<KeptLookTicket> = {}): KeptLookTicket =>
  ({ board: "fattinterior", boardName: "Fatt interior", id, title: "Make a look: A pixel-art office", look: "pixel-art-office", kind: "make", at: "2026-12-15T00:00:00Z", ...p });

test("kept look tickets: newest first, one per ticket, at most KEEP", () => {
  let list: KeptLookTicket[] = [];
  for (let i = 0; i < KEEP + 5; i++) list = withKept(list, e(`t_${i}`));
  expect(list.length).toBe(KEEP);
  expect(list[0].id).toBe(`t_${KEEP + 4}`);
  list = withKept(list, e("t_12", { title: "again" }));
  expect(list.filter((x) => x.id === "t_12").length).toBe(1);
  expect(list[0].title).toBe("again");
  // The same id on another board is another ticket.
  expect(withKept([e("t_1")], e("t_1", { board: "kanban" })).length).toBe(2);
});

test("stored text that isn't a well-formed list is read as nothing; bad entries are left out", () => {
  expect(parseKept(null)).toEqual([]);
  expect(parseKept("{")).toEqual([]);
  expect(parseKept('{"a":1}')).toEqual([]);
  const good = e("t_1");
  const bad = [{ ...good, board: "../x" }, { ...good, id: "a b" }, { ...good, look: "Up" }, { ...good, kind: "other" }, null, 3];
  expect(parseKept(JSON.stringify([...bad, good]))).toEqual([good]);
  expect(parseKept(JSON.stringify(Array.from({ length: 40 }, (_, i) => e(`t_${i}`)))).length).toBe(KEEP);
  expect(parseKept(JSON.stringify([{ ...good, title: "x".repeat(500) }]))[0].title.length).toBe(120);
});

test("a kept ticket is finished when it is in Review or Done, is gone, or its new look is in the folder", () => {
  expect(finished(e("t_1"), { status: "in_progress" }, null)).toBe(false);
  expect(finished(e("t_1"), undefined, null)).toBe(false);
  expect(finished(e("t_1"), { status: "review" }, null)).toBe(true);
  expect(finished(e("t_1"), { status: "done" }, null)).toBe(true);
  expect(finished(e("t_1"), null, null)).toBe(true);
  expect(finished(e("t_1"), { status: "in_progress" }, new Set(["pixel-art-office"]))).toBe(true);
  // A change to a look that is in the folder is still at work.
  expect(finished(e("t_1", { kind: "change" }), { status: "in_progress" }, new Set(["pixel-art-office"]))).toBe(false);
});

import { expect, test } from "bun:test";
import type { Teammate } from "../../lib/api/types/huddle";
import { everyoneRests, faceRow, findMates, restsText, startLabel, startSentence, startsFirst } from "./startWords";

const m = (name: string, o: Partial<Teammate> = {}): Teammate => ({ name, label: name, does: "", canWork: !o.restsTill && !o.why, restsTill: null, why: null, isDefault: false, aiOf: null, ...o }) as Teammate;
const clock = (iso: string) => iso.slice(11, 16);
const at = (t: string) => `2026-12-16T${t}:00.000Z`;
const say = (list: Teammate[], who = list[0], asks = false) => { const s = startSentence(list, who, clock, asks); return s.who + s.rest; };

test("the default teammate is picked, else the board's AI's own one, else the first", () => {
  expect(startsFirst([m("a"), m("b", { isDefault: true })])?.name).toBe("b");
  expect(startsFirst([m("a"), m("codex", { aiOf: "codex" })], "codex")?.name).toBe("codex");
  expect(startsFirst([m("a"), m("b")])?.name).toBe("a");
  expect(startsFirst([])).toBeNull();
});

test("the row: everyone when they fit, else the first ones with the picked one always in it", () => {
  const list = ["a", "b", "c", "d", "e"].map((n) => m(n));
  expect(faceRow(list, list[0], 5)).toEqual({ shown: list, all: false });
  expect(faceRow(list, list[1], 4).shown.map((x) => x.name)).toEqual(["a", "b", "c", "d"]);
  expect(faceRow(list, list[4], 4)).toMatchObject({ all: true, shown: [{ name: "e" }, { name: "a" }, { name: "b" }, { name: "c" }] });
});

test("the sentence says what will happen", () => {
  const rest = m("claude", { restsTill: at("16:00") });
  expect(say([m("claude"), m("codex")])).toBe("@claude starts now. Others can visit or carry on later.");
  expect(say([m("claude"), m("codex")], undefined, true)).toBe("@claude asks first, then does the work. Others can visit or carry on later.");
  expect(say([m("claude")])).toBe("@claude starts now. Add a teammate and someone can carry on when @claude rests.");
  expect(say([rest, m("codex")])).toBe("@claude is resting and starts by itself at 16:00. Pick someone else to start now.");
  expect(say([rest])).toBe("@claude is resting and starts by itself at 16:00.");
  const back = m("codex", { restsTill: at("15:30") });
  expect(say([rest, back])).toBe("@claude starts by itself at 16:00. @codex is back first, at 15:30.");
  expect(say([rest, back], back)).toBe("@codex is back first, at 15:30, and starts by itself.");
  // No time: the board says why, with one full stop.
  for (const why of ["Claude is not signed in", "Claude is not signed in."]) {
    expect(say([m("claude", { why }), m("codex")])).toBe("@claude can't start yet: Claude is not signed in. It starts by itself once that is fixed. Pick someone else to start now.");
  }
});

test("everyone rests only when nobody can work and all come back by themselves", () => {
  const rest = m("a", { restsTill: at("16:00") });
  expect(everyoneRests([rest, m("b", { restsTill: at("15:00") })])).toBe(true);
  expect(everyoneRests([rest, m("b")])).toBe(false);
  expect(everyoneRests([rest, m("b", { why: "Not signed in" })])).toBe(false);
  expect(everyoneRests([rest])).toBe(false);
});

test("the button and the list say when", () => {
  expect(startLabel(m("a"), clock)).toBe("Create and start");
  expect(startLabel(m("a", { restsTill: at("16:00") }), clock)).toBe("Create, starts at 16:00");
  expect(startLabel(m("a", { why: "x" }), clock)).toBe("Create, starts by itself");
  expect(restsText(m("a"), clock)).toBeUndefined();
  expect(restsText(m("a", { restsTill: at("16:00") }), clock)).toBe("Resting till 16:00");
  expect(restsText(m("a", { why: "Not signed in." }), clock)).toBe("Not signed in");
});

test("the search looks at the handle, the nameplate and what they do", () => {
  const list = [m("qa", { label: "Tess", does: "Runs the tests" }), m("codex", { label: "Codex" })];
  for (const q of ["@qa", "tess", "RUNS"]) expect(findMates(list, q)).toEqual([list[0]]);
  expect(findMates(list, " ")).toHaveLength(2);
  expect(findMates(list, "zzz")).toHaveLength(0);
});

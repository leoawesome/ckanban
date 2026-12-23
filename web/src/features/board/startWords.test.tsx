import { expect, test } from "bun:test";
import type { Teammate } from "../../lib/api/types/huddle";
import { type Asks, everyoneRests, faceRow, findMates, restsText, startLabel, startSentence, startsFirst } from "./startWords";

const m = (name: string, o: Partial<Teammate> = {}): Teammate => ({ name, label: name, does: "", canWork: !o.restsTill && !o.why, restsTill: null, why: null, isDefault: false, aiOf: null, ...o }) as Teammate;
const clock = (iso: string) => iso.slice(11, 16);
const at = (t: string) => `2026-12-16T${t}:00.000Z`;
const say = (list: Teammate[], who = list[0], asks: Asks = false) => { const s = startSentence(list, who, clock, asks); return s.who + s.rest; };

test("the default teammate is picked, else the first legacy teammate", () => {
  expect(startsFirst([m("a"), m("b", { isDefault: true })])?.name).toBe("b");
  expect(startsFirst([m("a"), m("codex", { aiOf: "codex" })], "codex")?.name).toBe("a");
  expect(startsFirst([m("ink"), m("fox", { aiOf: "claude" })], null)?.name).toBe("ink");
  expect(startsFirst([m("a"), m("b")])?.name).toBe("a");
  expect(startsFirst([])).toBeNull();
});

test("New ticket keeps the default and built-ins in fixed slots even after picking from All", () => {
  const claude = m("fox", { aiOf: "claude", isDefault: true });
  const codex = m("owl", { aiOf: "codex" });
  const gemini = m("gemini", { aiOf: "gemini" }), grok = m("grok", { aiOf: "grok" });
  const qa = m("qa"), reviewer = m("reviewer");
  const list = [qa, grok, reviewer, gemini, claude, codex];
  const first = startsFirst(list);
  expect(faceRow(list, first, 4)).toEqual({ shown: [claude, codex, gemini, grok], all: true });
  expect(faceRow(list, first, 6)).toEqual({ shown: [claude, codex, gemini, grok, qa, reviewer], all: false });
  expect(findMates(list, "review")).toEqual([reviewer]);
});

test("custom defaults, missing AIs and Claude-only choices use just the eligible list", () => {
  const qa = m("qa", { isDefault: true }), claude = m("claude", { aiOf: "claude" }), other = m("other");
  expect(faceRow([other, claude, qa], qa, 4).shown).toEqual([qa, claude, other]);
});

test("New ticket suppresses the browser tap flash and keeps keyboard focus", async () => {
  const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
  expect(css).toMatch(/\.who-starts \.dk-pick\s*\{[^}]*-webkit-tap-highlight-color: transparent/);
  expect(css).toContain(".dk-pick:focus-visible");
});

test("the sentence says what will happen", () => {
  const rest = m("claude", { restsTill: at("16:00") });
  expect(say([m("claude"), m("codex")])).toBe("@claude starts now. Others can visit or carry on later.");
  expect(say([m("claude"), m("codex")], undefined, true)).toBe("@claude asks first, then does the work. Others can visit or carry on later.");
  expect(say([m("claude"), m("codex")], undefined, "link")).toBe("@claude reads it first, then waits for your pick. Others can visit or carry on later.");
  for (const [asks, reads] of [["link", "reads it"], ["picture", "looks at it"]] as const) {
    for (const [words, then] of [[false, "waits for your pick"], [true, "does what you wrote"]] as const) {
      expect(startSentence([m("claude"), m("codex")], m("claude"), clock, asks, words).rest).toBe(` ${reads} first, then ${then}. Others can visit or carry on later.`);
    }
  }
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
  expect(startLabel(m("a"), clock, true)).toBe("Ask @a");
  expect(startLabel(m("a"), clock, false)).toBe("Start with @a");
  expect(startLabel(m("a"), clock, "link")).toBe("Read it with @a");
  expect(startLabel(m("a", { restsTill: at("16:00") }), clock, false)).toBe("@a starts at 16:00");
  expect(startLabel(m("a", { why: "x" }), clock, false)).toBe("Wait for @a");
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

test("bot identities survive shared Agents, renames and switches without a substitute", () => {
  const runsOn = { ai: "codex" } as Teammate["runsOn"];
  const pip = m("a".repeat(32), { handle: "pip", label: "Pip", runsOn, isDefault: true });
  const fox = m("b".repeat(32), { handle: "fox", runsOn });
  expect(findMates([pip, fox], "@fox")).toEqual([fox]);
  expect(startsFirst([fox])).toBeNull();
  const renamed = { ...pip, handle: "owl", runsOn: { ...runsOn, ai: "claude" as const } };
  expect(startsFirst([fox, renamed])?.name).toBe(pip.name);
  expect(startLabel(renamed, clock, false)).toBe("Start with @owl");
  expect(findMates([renamed], pip.name)).toEqual([]);
});

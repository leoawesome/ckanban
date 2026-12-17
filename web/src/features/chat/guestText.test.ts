import { expect, test } from "bun:test";
import type { GuestOptions, GuestTurn } from "../../lib/api/types/guests";
import { aim, aimedAt, answerState, draftWait, fileChips, guestRows, guestTurnsKey, noteLine, pathParts, readOnlyLine, shortWhy, turnNotes, workingWords } from "./guestText";

const opts: GuestOptions = {
  ais: [
    { id: "claude", handle: "claude", name: "Claude", canRun: true, why: null, modelLabel: "Claude Opus 5.5" },
    { id: "grok", handle: "grok", name: "Grok", canRun: false, why: "Grok is at its limit till 16:00", modelLabel: "Grok 5" },
    { id: "codex", handle: "codex", name: "Codex", canRun: true, why: null, modelLabel: "Codex GPT-6.1 Sol" },
    { id: "gemini", handle: "gemini", name: "Gemini", canRun: false, why: "Gemini is not signed in", modelLabel: "Gemini 3" },
  ],
  teammates: [
    { name: "reviewer", handle: "reviewer", ai: "claude", aiName: "Claude", modelLabel: "Claude Opus 5.5", canRun: true, why: null, about: "Finds bugs in a change. Then more." },
    { name: "codex-fan", handle: "codex-fan", ai: "codex", aiName: "Codex", modelLabel: "Codex GPT-6.1 Sol", canRun: false, why: "Codex is not signed in" },
  ],
  guests: [{ key: "codex", kind: "ai", ai: "codex" }],
  readOnly: false,
  readOnlyWhy: null,
};

test("picker: AIs first in a fixed order, then teammates, greyed with a short reason", () => {
  const r = guestRows(opts, "");
  expect(r.ais.map((x) => x.handle)).toEqual(["codex", "gemini", "grok", "claude"]);
  expect(r.ais[0]).toMatchObject({ sub: "Codex · GPT-6.1 Sol · ready", off: null, joined: true });
  expect(r.ais[1]).toMatchObject({ sub: "Gemini · not signed in", off: "not signed in" });
  expect(r.ais[2].off).toBe("at its limit till 16:00");
  expect(r.ais[3].sub).toBe("Claude · Opus 5.5 · ready");
  expect(r.teammates[0].sub).toBe("Claude · Opus 5.5 · Finds bugs in a change.");
  expect(r.teammates[1]).toMatchObject({ off: "not signed in", sub: "Codex · not signed in" });
});

test("picker: the query keeps prefix matches first, then the ones containing it", () => {
  const r = guestRows(opts, "co");
  expect(r.ais.map((x) => x.handle)).toEqual(["codex"]);
  expect(r.teammates.map((x) => x.handle)).toEqual(["codex-fan"]);
  expect(guestRows(opts, "ex").ais.map((x) => x.handle)).toEqual(["codex"]);
  expect(guestRows(null, "").ais).toEqual([]);
});

test("short reasons and the read-only line never say main ticket", () => {
  expect(shortWhy("Codex is at its limit till 16:00", "codex")).toBe("at its limit till 16:00");
  expect(shortWhy(null, "codex")).toBe("can't run now");
  expect(readOnlyLine(true, "read only in Planning")).toBe("Visitors only read here, since this ticket is in Planning.");
  expect(readOnlyLine(true, "read only here: this ticket plans the work, and its tasks change the files"))
    .toBe("Visitors only read here: this ticket plans the work, and its tasks change the files.");
  expect(readOnlyLine(true, "a main ticket only plans its tasks")).not.toContain("main ticket");
  expect(readOnlyLine(false, "read only in Planning")).toBeNull();
});

const turn = (x: Partial<GuestTurn>): GuestTurn => ({ id: "g1", key: "codex", kind: "ai", ai: "codex", at: "2026-12-16T14:12:00Z", text: "@codex look", status: "done", ...x });

test("the turns key moves when a turn changes state, not otherwise", () => {
  const a = guestTurnsKey([turn({ status: "working" })]);
  expect(guestTurnsKey([turn({ status: "working", statusLine: "new words" })])).toBe(a);
  expect(guestTurnsKey([turn({ status: "done", endedAt: "x" })])).not.toBe(a);
  expect(guestTurnsKey(undefined)).toBe("");
});

test("status words, notes and the note to the ticket's AI", () => {
  expect(workingWords(turn({ status: "queued" }))).toBe("Waits for Codex to finish its answer, then goes next.");
  expect(workingWords(turn({ status: "working", statusLine: "Codex is answering." }))).toBe("Codex is answering.");
  expect(turnNotes(turn({ status: "failed", statusLine: "Codex is not signed in, so Codex didn't answer." }))).toEqual(["Codex is not signed in, so Codex didn't answer."]);
  expect(turnNotes(turn({ status: "cut" }))[0]).toContain("restarted");
  expect(turnNotes(turn({ notice: "Only @codex was asked; mention @grok in its own message.", readOnly: true, readOnlyWhy: "read only in Backlog",
    savedToHistory: true, statusLine: "Claude gets Codex's answer with your next message. Codex saved to version history; the board did not undo it." })))
    .toEqual(["Only @codex was asked; mention @grok in its own message.", "Codex only read here, since this ticket is in Backlog.", "Codex saved to version history; the board did not undo it."]);
  expect(noteLine(turn({ notePending: true }), "Claude")).toBe("Claude gets Codex's answer with your next message.");
  expect(noteLine(turn({ notePending: true, files: [{ path: "a.ts", how: "changed" }] }), "Claude")).toBe("Claude gets Codex's answer and change with your next message.");
  expect(noteLine(turn({ notePending: false, noteAt: "x" }), "Claude")).toBe("Claude got Codex's answer with your message.");
  expect(noteLine(turn({ status: "failed" }), "Claude")).toBeNull();
  expect(noteLine(turn({ kind: "teammate", teammate: "reviewer", key: "reviewer", notePending: true }), "Codex")).toBe("Codex gets reviewer's answer with your next message.");
});

test("a failed turn says each thing once, and still says what it changed", () => {
  const files = [{ path: "src/a.ts", how: "changed", both: true }, { path: "b.ts", how: "added" }];
  const saved = "Codex saved to version history; the board did not undo it.";
  const line = `Codex's run failed (1). ${saved} Claude had also changed src/a.ts in its turn: check that no change was lost.`;
  const t = turn({ status: "failed", statusLine: line, files, savedToHistory: true, notePending: true, hasAnswer: false });
  expect(turnNotes(t, "Claude")).toEqual([line]);
  expect(noteLine(t, "Claude")).toBe("Claude hears about Codex's change with your next message.");
  expect(noteLine({ ...t, notePending: false, noteAt: "x" }, "Claude")).toBe("Claude heard about Codex's change with your message.");
  // A cut turn has no such line of its own, so the notes say it.
  expect(turnNotes(turn({ status: "cut", savedToHistory: true, files }), "Claude").slice(1)).toEqual([
    "Claude had also changed src/a.ts in its turn: check that no change was lost.", saved]);
});

test("an answered turn warns about a file the ticket's AI changed too", () => {
  const t = turn({ statusLine: "Claude gets Codex's answer with your next message. Claude had also changed a.ts in its turn: check that no change was lost.", files: [{ path: "a.ts", how: "changed", both: true }] });
  expect(turnNotes(t, "Claude")).toEqual(["Claude had also changed a.ts in its turn: check that no change was lost."]);
  expect(turnNotes(turn({ files: [{ path: "a.ts", how: "changed" }] }), "Claude")).toEqual([]);
});

test("an answer still loading or that couldn't be loaded is never \"no answer\"", () => {
  const t = turn({ hasAnswer: true });
  expect(answerState(t, false, false)).toBe("loading");
  expect(answerState(t, false, true)).toBe("failed");
  expect(answerState(t, true, false)).toBe("failed");
  expect(answerState({ ...t, answer: "Yes." }, true, true)).toBe("shown");
  expect(answerState(turn({ status: "failed", hasAnswer: false }), false, false)).toBe("none");
});

test("a chip keeps the file name apart from its folder; both screens say not signed in", () => {
  expect(pathParts("web/src/a.ts")).toEqual({ dir: "web/src/", name: "a.ts" });
  expect(pathParts("a.ts")).toEqual({ dir: "", name: "a.ts" });
  expect(shortWhy("Grok isn't signed in.", "grok")).toBe("not signed in");
});

test("file chips show the first three and count the rest", () => {
  const f = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f${i}`, how: "changed" }));
  expect(fileChips(f(2))).toEqual({ shown: f(2), more: 0, total: 2 });
  expect(fileChips(f(5), 4)).toMatchObject({ more: 6, total: 9 });
  expect(fileChips(null).total).toBe(0);
});

const known = [{ who: "dev" }, { who: "hoot", ai: "codex" }, { who: "gemini", ai: "gemini" }, { who: "reviewer" }];

test("who gets the message: the first known name anywhere, as the server reads it", () => {
  expect(aimedAt("@Reviewer fix it", known)).toBe("reviewer");
  expect(aimedAt("can you ask @gemini to check, then @reviewer", known)).toBe("gemini");
  expect(aimedAt("@codex look", known)).toBe("hoot");
  // Whoever sits here, named first, gets it.
  expect(aimedAt("@dev is @gemini right?", known)).toBe("dev");
  for (const none of ["fix it", "", "@nobody hi", "mail a@gemini.com", "`@gemini` in code", "```\n@gemini\n```", "> @gemini said so", "@gemini/pkg", "/model @gemini"]) expect([none, aimedAt(none, known)]).toEqual([none, null]);
});

test("asking a teammate swaps the @ in front; whoever sits here needs one only when the text names somebody else", () => {
  expect(aim("", "hoot", "dev", known)).toBe("@hoot ");
  expect(aim("fix it", "hoot", "dev", known)).toBe("@hoot fix it");
  expect(aim("@codex fix it", "hoot", "dev", known)).toBe("@hoot fix it");
  expect(aim("@hoot fix it", "reviewer", "dev", known)).toBe("@reviewer fix it");
  expect(aim("@hoot fix it", "dev", "dev", known)).toBe("fix it");
  expect(aim("ask @gemini too", "dev", "dev", known)).toBe("@dev ask @gemini too");
  expect(aim("@nobody hi", "dev", "dev", known)).toBe("@nobody hi");
});

test("live check A: when both AIs worked, the card says either could have saved, as the server did", () => {
  const server = "Version history changed while Codex worked (Codex or Claude saved to it); the board did not undo it.";
  const t = turn({ savedToHistory: true, bothWorked: true, statusLine: `Claude gets Codex's answer with your next message. ${server}` });
  expect(turnNotes(t, "Claude")).toEqual([server]);
  // Without the server's words, the card says the same from bothWorked.
  expect(turnNotes(turn({ status: "cut", savedToHistory: true, bothWorked: true }), "Claude").slice(1)).toEqual([server]);
  expect(turnNotes(turn({ status: "cut", savedToHistory: true, bothWorked: false }), "Claude").slice(1)).toEqual(["Codex saved to version history; the board did not undo it."]);
});

test("the saved sentence keeps a guest name with a dot whole", () => {
  const saved = "dr.who saved to version history; the board did not undo it.";
  const t = turn({ kind: "teammate", teammate: "dr.who", key: "dr.who", savedToHistory: true, statusLine: `Claude gets dr.who's answer with your next message. ${saved}` });
  expect(turnNotes(t, "Claude")).toEqual([saved]);
});

test("the wait follows the first known mention for one draft, otherwise the owner", () => {
  const wait = (text: string) => draftWait(text, "claude", "later", [
    { who: "reviewer", canWork: false, restsTill: "tomorrow" },
    { who: "codex", canWork: true, restsTill: null },
  ], [{ who: "claude" }, { who: "reviewer" }, { who: "codex" }]);
  expect(wait(" ")).toBeNull();
  expect(wait("@reviewer check")).toEqual({ who: "reviewer", at: "tomorrow" });
  expect(wait("@codex check")).toBeNull();
  expect(wait("continue")).toEqual({ who: "claude", at: "later" });
  expect(wait("ask @reviewer")).toEqual(wait("@reviewer check"));
  expect(wait("@claude ask @reviewer")).toEqual(wait("continue"));
});

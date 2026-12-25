import { expect, test } from "bun:test";
import { confirmText, filesChanged, overlapText, resultNote, runLength } from "./runUndoText";

const run = (x: Record<string, unknown>) => ({ state: "ready", ...x }) as Parameters<typeof filesChanged>[0];
const four = [
  { path: "prices.html", change: "changed" as const },
  { path: "about.html", change: "changed" as const },
  { path: "styles.css", change: "changed" as const },
  { path: "images/two-cols.png", change: "added" as const },
];

test("runLength: seconds, minutes, hours", () => {
  expect([runLength(45_000), runLength(180_000), runLength(3_900_000)]).toEqual(["45s", "3 min", "1h 5m"]);
});

test("the card and the dialog say how many files, and what happens to new ones", () => {
  expect(filesChanged(run({ count: 4, files: four }))).toBe("4 files changed");
  expect(filesChanged(run({ count: 1 }))).toBe("1 file changed");
  expect(confirmText(run({ count: 4, files: four }), false)).toBe("The 3 files this run changed go back to how they were just before it started. The new file it added is removed.");
  expect(confirmText(run({ count: 1, files: [four[0]] }), false)).toBe("The file this run changed goes back to how it was just before it started.");
  expect(confirmText(run({ count: 4, files: four }), true)).toBe("The run's changes come back in the 4 files it changed, as they were when it finished.");
});

test("after an undo: green when every file went back, amber naming the files kept and why", () => {
  expect(resultNote(run({ state: "ready" }))).toBeNull();
  expect(resultNote(run({ state: "undone", done: 4, kept: [] }))).toEqual({ tone: "ok", lead: "Undone. All 4 files are back to how they were before this run.", files: [], rest: "" });
  const why = "it changed again after this run, so it was left as it is now";
  expect(resultNote(run({ state: "undone", done: 3, kept: [{ path: "styles.css", why }] }))).toEqual({
    tone: "warn", lead: "Undone, except ", files: ["styles.css"], rest: `: ${why}. The other 3 files are back to how they were.`,
  });
  expect(resultNote(run({ state: "undone", done: 1, kept: [{ path: "a", why }, { path: "b", why }] }))!.rest)
    .toBe(": they changed again after this run, so they were left as they are now. The other file is back to how it was.");
  expect(resultNote(run({ state: "redone", done: 4, kept: [] }))!.lead).toBe("Redone. The run's changes are back in all 4 files.");
});

test("a task's work says task, not run", () => {
  const task = { id: "t_1", title: "New prices" };
  expect(confirmText(run({ task, count: 4, files: four }), false)).toBe("The 3 files this task changed go back to how they were just before its work came in. The new file it added is removed.");
  expect(confirmText(run({ task, count: 1, files: [four[0]] }), true)).toBe("The task's changes come back in the file it changed, as they were when it finished.");
  expect(resultNote(run({ task, state: "undone", done: 2, kept: [] }))!.lead).toBe("Undone. All 2 files are back to how they were before this task's work.");
  expect(resultNote(run({ task, state: "redone", done: 2, kept: [] }))!.lead).toBe("Redone. The task's changes are back in all 2 files.");
  expect(overlapText(run({ task }))).toContain("only this task's files");
  expect(overlapText(run({}))).toContain("may include its changes");
});

import { expect, test } from "bun:test";
import { questionLine, startBox } from "./startConfirm";

const huddle = (huddleState?: "working" | "quiet" | "closeRequested", handInWaiting = false) =>
  ({ kind: "huddle-open", message: "x", huddleState, handInWaiting });

test("a quiet huddle offers Close huddle & start as the main button and Not now", () => {
  const b = startBox(huddle("quiet"));
  expect(b.title).toBe("The huddle looks finished");
  expect(b.primary).toEqual({ label: "Close huddle & start", answer: "close" });
  expect(b.secondary).toEqual({ label: "Not now", answer: null });
});

test("a working huddle keeps Not now as the main button and Start anyway second; no state counts as working", () => {
  for (const b of [startBox(huddle("working")), startBox(huddle())]) {
    expect(b.title).toBe("The huddle is still working");
    expect(b.primary).toEqual({ label: "Not now", answer: null });
    expect(b.secondary).toEqual({ label: "Start anyway", answer: "anyway" });
  }
});

test("a working huddle is worded by what holds it: an open finding or an unanswered tag isn't someone working", () => {
  const finding = startBox({ ...huddle("working"), huddleWhy: "finding" as const });
  expect(finding.title).toBe("The huddle has an open finding");
  expect(finding.text).not.toContain("still working");
  expect(startBox({ ...huddle("working"), huddleWhy: "tag" as const }).title).toBe("The huddle waits for an answer");
  expect(startBox({ ...huddle("working"), huddleWhy: "active" as const }).title).toBe("The huddle is still working");
  expect([finding.primary.answer, finding.secondary.answer]).toEqual([null, "anyway"]);
});

test("a hand-in waiting never offers to close the huddle (closing would drop it)", () => {
  for (const s of ["quiet", "closeRequested", "working"] as const) {
    const b = startBox(huddle(s, true));
    expect([b.primary.answer, b.secondary.answer]).toEqual([null, "anyway"]);
  }
});

test("a huddle starting while a run works asks Start anyway, with Not now", () => {
  const b = startBox({ kind: "run-active", message: "A run is working." });
  expect(b.text).toBe("A run is working.");
  expect([b.primary.label, b.secondary.label]).toEqual(["Start anyway", "Not now"]);
});

test("a second question waits for the first: each caller gets only its own answer", async () => {
  const line = questionLine<string>();
  let shown = 0;
  line.subscribe(() => shown++);
  const first = line.ask("one");
  const second = line.ask("two");
  expect(line.current()?.q).toBe("one");
  line.answer("close");
  expect(await first).toBe("close");
  expect(line.current()?.q).toBe("two");
  line.answer(null);
  expect(await second).toBeNull();
  expect(line.current()).toBeNull();
  expect(shown).toBe(3);
});

test("the box going away answers every waiting question with Not now", async () => {
  const line = questionLine<string>();
  const a = line.ask("a"), b = line.ask("b");
  line.clear();
  expect([await a, await b]).toEqual([null, null]);
});

import { expect, test } from "bun:test";
import { nextMotion, type DeskFrame, type Motion } from "./deskMotion";

const frame: DeskFrame = { ticket: "a", who: "qa", ready: true, state: "plain", visitors: [], result: false, since: 0 };
const step = (prev?: Motion, patch?: Partial<DeskFrame>, expired?: string) => nextMotion(prev, { ...frame, ...patch }, 100, expired);
const visitor = { handle: "codex", turn: "one", at: 110 };
const visit = { visitors: [visitor] };
const review = { review: "h", state: "meeting" as const, since: 120 };
const answer = { closed: "h", result: true };

test("mount, reopen, hydration and ticket switches establish a baseline", () => {
  for (const data of [visit, review, answer, { state: "working" as const, since: 111 }]) {
    expect(step(undefined, data).event).toBeUndefined();
    expect(step(step(undefined, { ready: false }), data).event).toBeUndefined();
    expect(step(step(undefined, { ticket: "b", state: "resting" }), data).event).toBeUndefined();
  }
  expect(step(step(), { visitors: [{ ...visitor, at: 90 }] }).event).toBeUndefined();
  expect(step(step(), { ...review, since: 90 }).event).toBeUndefined();
  expect(step(step(undefined, { closed: "h" }), answer).event).toBeUndefined();
});

test("only new guest turns greet, preserving the same key across ordinary updates", () => {
  const hello = step(step(), visit);
  expect(hello.event).toBe("visit:one");
  expect(step(hello, visit).event).toBe(hello.event);
  expect(step(step(hello), visit).event).toBeUndefined();
  const again = step(hello, { visitors: [{ ...visitor, turn: "two", at: 130 }] });
  expect(again.event).toBe("visit:two");
  expect(step(again, { visitors: [visitor, { handle: "design", turn: "three", at: 140 }] }).visitor).toBe("design");
  expect(step(step(undefined, { visitors: [{ handle: "codex", at: NaN }] }), visit).event).toBeUndefined();
});

test("a matching observed round needs a real result, including when it arrives after closure", () => {
  const open = step(step(), review);
  expect(open.event).toBe("review");
  const closed = step(open, { closed: "h" });
  expect(closed.event).toBeUndefined();
  const note = step(closed, answer);
  expect(note.event).toBe("note");
  expect(step(note, answer).event).toBe("note");
  expect(step(step(note, answer, "h"), answer).event).toBeUndefined();
  expect(step(open, { ...answer, closed: "other" }).event).toBeUndefined();
  expect(step(step(open), answer).event).toBeUndefined();
  expect(step(open, { ...answer, state: "resting" }).event).toBe("doze");
});

test("only the same sleeper waking for a new run gets the wake motion", () => {
  const nap = step(step(), { state: "resting" });
  expect(step(nap, { state: "choose" }).event).toBe("doze");
  const run = { state: "working" as const, since: 150 };
  const wake = step(nap, run);
  expect(wake.event).toBe("wake");
  expect(step(wake, run).event).toBe("wake");
  expect(step(step(wake, { state: "resting" }), run).event).toBeUndefined();
  expect(step(nap, { ...run, since: 80 }).event).toBeUndefined();
  expect(step(nap, { ...run, who: "codex" })).toMatchObject({ seated: true });
  expect(step(nap, { ...run, who: "codex" }).event).toBeUndefined();
  expect(step(step(), run).event).toBeUndefined();
});

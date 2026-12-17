import { expect, test } from "bun:test";
import { fixLabel, fixMessage, foundTitle, groupActs, groupLine, handGroup, leftOutLine, withoutLine } from "./meetingText";

const T = (h: number, m = 0) => new Date(2026, 11, 17, h, m).toISOString();
const now = Date.parse(T(14, 12));
const p = (handle: string, restsTill: string | null = null, canCome = !restsTill) => ({ handle, canCome, restsTill });
const group = (people: ReturnType<typeof p>[], x = {}) => ({ ...handGroup(people), ...x });

test("some can come: who rests till when, what it costs at most, and both ways to start", () => {
  const g = group([p("a"), p("b"), p("c"), p("d"), p("security", T(16)), p("qa", T(16))], { credit: { fiveHourPct: 9 }, creditNow: { fiveHourPct: 5.4 } });
  expect(groupLine(g, now)).toBe("4 can come now. @security and @qa rest till 16:00. Uses at most about 6% of your 5-hour credit.");
  expect(groupActs(g, now)).toEqual({ start: "Start with 4", wait: "Wait for all, 16:00" });
});
test("everyone, nobody, and someone who can never come", () => {
  expect(groupLine(group([p("a"), p("b")]), now)).toBe("Both can come now.");
  expect(groupActs(group([p("a"), p("b")]), now)).toEqual({ start: "Start, 2 go in", wait: null });
  const none = group([p("a", T(15, 30)), p("b", T(16))]);
  expect(groupLine(none, now)).toBe("Nobody can come now. @a rests till 15:30. @b rests till 16:00.");
  expect(groupActs(none, now)).toEqual({ start: null, wait: "Wait for all, 16:00" });
  const never = group([p("a"), p("grok", null, false)]);
  expect(groupLine(never, now)).toBe("1 can come now. @grok can't come.");
  expect(groupActs(never, now)).toEqual({ start: "Start with 1", wait: null });
  expect(groupActs(group([]), now)).toEqual({ start: null, wait: null });
});
test("who stayed out", () => {
  expect(leftOutLine([p("security", T(16)), p("qa", T(16))], now)).toBe("@security and @qa rest till 16:00. The meeting went ahead without them.");
  expect(withoutLine([p("qa")])).toBe("Went ahead without @qa.");
  expect(leftOutLine([], now)).toBeNull();
});
test("the answer: one list, fixed whole or in part", () => {
  const items = [{ n: 1, level: "must", text: "Page 2 is skipped" }, { n: 2, level: null, text: "Old name" }];
  expect(foundTitle(items)).toBe("The meeting found 2 things to fix");
  expect(foundTitle([])).toBe("The meeting found nothing to fix");
  expect(foundTitle([items[1]])).toBe("The meeting came back with 1 point");
  expect([fixLabel(1), fixLabel(2), fixLabel(5), fixLabel(5, 2)]).toEqual(["Fix it", "Fix both", "Fix all 5", "Fix 2"]);
  expect(fixMessage(items, 2)).toBe("Fix both of these from the meeting:\n1. Page 2 is skipped\n2. Old name");
  expect(fixMessage([items[1]], 2)).toBe("Fix this one from the meeting and leave the rest:\n2. Old name");
});

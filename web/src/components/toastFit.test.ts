import { expect, test } from "bun:test";
import { hiddenOldest, planStack } from "./toastFit";

// Heights are oldest first, as the stack lists them. The newest always shows.
test("every message shows when the stack fits between the header and the bottom", () => {
  expect(hiddenOldest([60, 60, 60], 300, 8)).toBe(0);
});
test("the oldest messages give way first when the stack would reach the header", () => {
  // 844x390 with three long Undo messages: 109 + 8 + 109 + 8 + 109 > 230.
  expect(hiddenOldest([109, 109, 109], 230, 8)).toBe(1);
  expect(hiddenOldest([109, 109, 109], 120, 8)).toBe(2);
});
test("the newest message always shows, even when it alone is taller than the room", () => {
  expect(hiddenOldest([60, 200], 100, 8)).toBe(1);
});
test("no room measured yet keeps everything", () => {
  expect(hiddenOldest([], 0, 8)).toBe(0);
});

// Pass 10: three long Undo messages at 844x390 showed only two, and nothing said the third was there.
const twoLines = [109, 109, 109], oneLine = [56, 56, 56];
const measure = (compact: boolean) => (compact ? oneLine : twoLines);
test("a stack that fits keeps its full messages", () => {
  expect(planStack(measure, 400, 8, 24)).toEqual({ compact: false, hide: 0 });
});
test("when two-line messages can't all fit, each is cut to one line before any hides", () => {
  expect(planStack(measure, 230, 8, 24)).toEqual({ compact: true, hide: 0 });
});
test("when even one-line messages can't fit, the oldest hide and the +N line keeps its own room", () => {
  // 56 + 8 + 56 = 120 fits in 130, but not with the 24px "+1 more" line and its gap, so two hide.
  expect(planStack(measure, 130, 8, 24)).toEqual({ compact: true, hide: 2 });
  expect(planStack(measure, 160, 8, 24)).toEqual({ compact: true, hide: 1 });
});

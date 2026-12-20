import { expect, test } from "bun:test";
import { hiddenOldest } from "./toastFit";

// Heights are oldest first, as the stack lists them. The newest always shows.
test("every message shows when the stack fits between the header and the dock", () => {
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

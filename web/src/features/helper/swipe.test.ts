import { expect, test } from "bun:test";
import { SWIPE_COMMIT, SWIPE_GIVE, swipeAxis, swipeOffset, swipeRelease } from "./swipe";

const both = { done: true, snooze: true };
const snoozeOnly = { done: false, snooze: true };

test("a long swipe right marks done, left snoozes; a short one springs back", () => {
  expect(swipeRelease(SWIPE_COMMIT, both)).toBe("done");
  expect(swipeRelease(-SWIPE_COMMIT, both)).toBe("snooze");
  expect(swipeRelease(SWIPE_COMMIT - 1, both)).toBeNull();
  expect(swipeRelease(-(SWIPE_COMMIT - 1), both)).toBeNull();
  expect(swipeRelease(0, both)).toBeNull();
});

test("a row that can't be marked done only gives a little to the right, and never marks done", () => {
  expect(swipeOffset(40, snoozeOnly)).toBe(10);
  expect(swipeOffset(400, snoozeOnly)).toBe(SWIPE_GIVE);
  expect(swipeRelease(400, snoozeOnly)).toBeNull();
  expect(swipeOffset(-150, snoozeOnly)).toBe(-150);
  expect(swipeRelease(-150, snoozeOnly)).toBe("snooze");
  expect(swipeOffset(150, both)).toBe(150);
});

test("the swipe waits for a clear direction, and up and down stays a scroll", () => {
  expect(swipeAxis(5, 3)).toBeNull();
  expect(swipeAxis(14, 4)).toBe("swipe");
  expect(swipeAxis(-14, 4)).toBe("swipe");
  expect(swipeAxis(6, 15)).toBe("scroll");
  expect(swipeAxis(12, -12)).toBe("scroll");
});

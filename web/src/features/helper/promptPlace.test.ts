import { expect, test } from "bun:test";
import { chatPlace, near, nextLook, holdsNotice } from "./promptPlace";

test("wait for both clocks, and don't measure a blocked spot every second", () => {
  expect(nextLook(4999, false, 0)).toBe(1000);
  expect(nextLook(5000, true, 0)).toBe(1000);
  expect(nextLook(5000, false, 0)).toBe(0);
  expect(nextLook(5000, false, 10000)).toBe(5000);
  expect(nextLook(10000, false, 10000)).toBe(0);
});

test("release the notice after one minute waiting, but never beside a visible question", () => {
  expect(holdsNotice(59999, false)).toBe(true);
  expect(holdsNotice(60000, false)).toBe(false);
  expect(holdsNotice(61000, true)).toBe(true);
});

test("clearance on all sides including a control bigger than the card", () => {
  const box = { top: 100, bottom: 200, left: 100, right: 300 };
  expect(near(box, { ...box, right: 92, left: 0 })).toBe(false);
  expect(near(box, { ...box, right: 93, left: 0 })).toBe(true);
  expect(near(box, { ...box, left: 308, right: 400 })).toBe(false);
  expect(near(box, { ...box, top: 208, bottom: 240 })).toBe(false);
  expect(near(box, { ...box, top: 0, bottom: 93 })).toBe(true);
  expect(near(box, { top: 0, left: 0, right: 500, bottom: 500 })).toBe(true);
});

test("follow the teammates, cap width and wait when they are gone", () => {
  expect(chatPlace(56, 280, 740, 800)).toEqual({ left: 68, width: 256, bottom: 72 });
  expect(chatPlace(56, 450, 400, 480)?.width).toBe(320);
  expect(chatPlace(56, 0, 0, 800)).toBeNull();
});

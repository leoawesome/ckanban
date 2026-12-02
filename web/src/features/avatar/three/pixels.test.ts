import { expect, test } from "bun:test";
import { shrinkFrame } from "./pixels";

test("shrinks by a box filter, flips rows and undoes premultiplied alpha", () => {
  // 2×2 read back bottom-up: bottom row opaque red, top row clear; shrink 2× to one pixel
  const src = new Uint8Array([255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect([...shrinkFrame(src, 2, 2)]).toEqual([255, 0, 0, 128]);
});

test("ss 1 only flips rows; clear pixels stay clear", () => {
  const s2 = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255, 0, 0, 0, 0, 7, 8, 9, 255]);
  expect([...shrinkFrame(s2, 2, 1)]).toEqual([0, 0, 0, 0, 7, 8, 9, 255, 1, 2, 3, 255, 4, 5, 6, 255]);
});

test("a half-covered soft shadow keeps its colour", () => {
  // premultiplied 50% black shadow next to clear: averages to 25% black
  const src = new Uint8Array([0, 0, 0, 128, 0, 0, 0, 0, 0, 0, 0, 128, 0, 0, 0, 0]);
  expect([...shrinkFrame(src, 2, 2)]).toEqual([0, 0, 0, 64]);
});

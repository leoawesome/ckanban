import { expect, test } from "bun:test";
import { MAX_THUMBS, photoTitle, questionPhotos, stepPhoto, swipeStep, thumbnails } from "./formPhotos";

const pics = (n: number) => Array.from({ length: n }, (_, i) => `/api/attachments/${String(i).padStart(32, "0")}.png`);

test("only board attachment links are kept", () => {
  expect(questionPhotos(undefined)).toEqual([]);
  expect(questionPhotos("x")).toEqual([]);
  const [png] = pics(1);
  const jpeg = `/api/attachments/${"a".repeat(32)}.jpeg`;
  expect(questionPhotos([png, jpeg, "/api/attachments/abc.png", "https://evil.test/a.png", "/Users/leo/a.png", 3, "/api/attachments/..", "/api/attachments/../x",
    `/api/attachments/${"A".repeat(32)}.png`, `/api/attachments/${"a".repeat(32)}.pdf`, `/api/attachments/${"a".repeat(32)}.svg`, `${png}?x=1`, `${png}/info`, "javascript:alert(1)"]))
    .toEqual([png, jpeg]);
});

test("up to 4 thumbnails, no badge", () => {
  expect(thumbnails([])).toEqual({ shown: [], more: 0 });
  expect(thumbnails(pics(2))).toEqual({ shown: pics(2), more: 0 });
  expect(thumbnails(pics(4))).toEqual({ shown: pics(4), more: 0 });
});

test("more than 4: the 4th square carries +N for itself and the rest", () => {
  expect(thumbnails(pics(5))).toEqual({ shown: pics(5).slice(0, MAX_THUMBS), more: 2 });
  expect(thumbnails(pics(6)).more).toBe(3);
  expect(thumbnails(pics(6)).shown).toHaveLength(4);
});

test("the viewer wraps round at both ends", () => {
  expect(stepPhoto(0, 1, 5)).toBe(1);
  expect(stepPhoto(4, 1, 5)).toBe(0);
  expect(stepPhoto(0, -1, 5)).toBe(4);
  expect(stepPhoto(0, 1, 1)).toBe(0);
  expect(stepPhoto(0, 1, 0)).toBe(0);
});

test("titles and swipes", () => {
  expect(photoTitle(1, 5)).toBe("Photo 2 of 5");
  expect(photoTitle(0, 1)).toBe("Photo");
  expect(swipeStep(-80, 5)).toBe(1);
  expect(swipeStep(80, 5)).toBe(-1);
  expect(swipeStep(20, 0)).toBe(0);
  expect(swipeStep(60, 80)).toBe(0);
});

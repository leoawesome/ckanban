import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PhotoThumbs, QuestionPhotos } from "./QuestionPhotos";

const pics = (n: number) => Array.from({ length: n }, (_, i) => `/api/attachments/${String(i).padStart(32, "0")}.png`);
const thumbs = (photos: string[], broken: string[] = []) =>
  renderToStaticMarkup(createElement(PhotoThumbs, { photos, broken: new Set(broken), onOpen: () => {}, onBroken: () => {} }));

test("no photos: nothing is drawn, so the form looks as before", () => {
  expect(renderToStaticMarkup(createElement(QuestionPhotos, { photos: [] }))).toBe("");
});

test("6 photos: 4 squares, +3 on the 4th", () => {
  const html = thumbs(pics(6));
  expect(html.match(/class="qthumb"/g)).toHaveLength(4);
  expect(html.replace(/<!-- -->/g, "")).toContain(">+3</span>");
  expect(html).toContain('aria-label="Open photo 4 of 6"');
});

test("a photo that won't load shows the placeholder, the others still show", () => {
  const [a, b] = pics(2);
  const html = thumbs([a, b], [a]);
  expect(html).toContain("qthumb-broken");
  expect(html).toContain("(couldn&#x27;t load)");
  expect(html).not.toContain(`src="${a}"`);
  expect(html).toContain(`src="${b}"`);
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PhotoThumbs, QuestionPhotos } from "./QuestionPhotos";

const pics = (n: number) => Array.from({ length: n }, (_, i) => `/api/attachments/${String(i).padStart(32, "0")}.png`);
const thumbs = (photos: string[], broken: string[] = []) =>
  renderToStaticMarkup(createElement(PhotoThumbs, { photos, broken: new Set(broken), onOpen: () => {}, onBroken: () => {} }));

test("no photos: nothing is drawn, so the form looks as before", () => {
  expect(renderToStaticMarkup(createElement(QuestionPhotos, { photos: [] }))).toBe("");
});

test("a question's pictures show whole; the thumbnails chat photos and Send cards share don't", () => {
  expect(renderToStaticMarkup(createElement(QuestionPhotos, { photos: pics(1) }))).toContain('class="qphotos whole"');
  expect(thumbs(pics(1))).not.toContain("whole");
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.qphotos\.whole img \{[^}]*object-fit: contain/);
  expect(css).toMatch(/\.qthumb img \{[^}]*object-fit: cover/);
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

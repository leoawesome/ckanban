import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AvatarFace } from "./AvatarFace";
import { animalMarkup } from "./animals";

test("paused: the idle animal greyed with a clock badge", () => {
  const html = renderToStaticMarkup(createElement(AvatarFace, { look: { animal: "cat", tile: "teal" }, mood: "paused", size: 48 }));
  expect(html).toContain('class="av idle paused"');
  expect(html).toContain("<feColorMatrix");
  expect(html).toContain('class="av-clock"');
  expect(html).toContain(animalMarkup("cat", "idle"));
  // Small faces keep the grey but leave the clock out, like every corner badge.
  expect(renderToStaticMarkup(createElement(AvatarFace, { look: { animal: "cat", tile: "teal" }, mood: "paused", size: 20 }))).not.toContain("av-clock");
});

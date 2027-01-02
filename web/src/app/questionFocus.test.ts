import { expect, test } from "bun:test";

test("keyboard focus between questions draws no outline around the whole form", async () => {
  const css = await Bun.file(new URL("./styles.css", import.meta.url)).text();
  // The group takes focus for shortcuts. Its controls keep their own focus indicators.
  const outlines = css.matchAll(/\.qcard:focus(?:-visible)?\s*\{[^}]*?\boutline:\s*([^;}]+)/g);
  expect(Array.from(outlines, match => match[1].trim())).toEqual(["none"]);
});

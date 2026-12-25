import { expect, test } from "bun:test";

// A phone on its side (about 390px tall): the ticket header and tabs leave the Huddle tab ~230px, which squeezed the
// feed to a few pixels and pushed Resume, Write anyway and the reply box off screen with no way to scroll to them.
const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
const short = css.split("@media (max-height: 500px) {").slice(1).map((s) => s.split("\n}")[0]).find((s) => s.includes("div.huddle"));

test("on short screens the Huddle tab scrolls as one page and keeps a screen-tall feed", () => {
  expect(short).toBeDefined();
  expect(short).toMatch(/\.panel-main:has\(> div\.huddle\) \{[^}]*overflow-y: auto;/);
  expect(short).toMatch(/\.panel-main > div\.huddle \{[^}]*flex: none;[^}]*min-height: var\(--page-h\);/);
});

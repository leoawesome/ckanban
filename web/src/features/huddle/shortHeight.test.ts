import { expect, test } from "bun:test";

// A phone on its side (about 390px tall): the ticket header and tabs leave the Huddle tab ~230px, which squeezed the
// feed to a few pixels and pushed Resume, Write anyway and the reply box off screen with no way to scroll to them.
const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
const short = css.split("@media ").find((s) => s.includes("(max-height: 500px)") && s.split("\n}")[0].includes("div.huddle"))?.split("\n}")[0];

test("on short screens the Huddle tab scrolls as one page and keeps a screen-tall feed", () => {
  expect(short).toBeDefined();
  expect(short).toMatch(/\.panel-main:has\(> div\.huddle\) \{[^}]*overflow-y: auto;/);
  expect(short).toMatch(/\.panel-main > div\.huddle \{[^}]*flex: none;[^}]*min-height: var\(--page-h\);/);
});

test("an upright phone above its keyboard (390x465 or 360x340) never expands the log like 844x390", () => {
  expect(short?.split("{")[0].trim()).toBe("(max-height: 500px) and (width > 500px)");
});

import { expect, test } from "bun:test";

const css = (await Bun.file(new URL("./styles.css", import.meta.url)).text()).replace(/\/\*[\s\S]*?\*\//g, "");
const rules = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, s]) => s.trim() === selector).map(([, , body]) => body);

// A tile's list scrolls, so it cuts off what leaves it: the first card's top border on hover and its focus ring were.
test("a tile's list has room above its first card, taken from the header so cards keep their place", () => {
  expect(rules(".board.bento .column-body")[0]).toContain("padding: var(--sp-2) var(--sp-3) var(--sp-3)");
  // Desktop, then phone.
  const heads = rules(".tile-head");
  expect(heads.length).toBe(2);
  for (const head of heads) expect(head).toMatch(/padding: var\(--sp-4\) var\(--sp-4\) var\(--sp-2\)/);
  expect(rules(".board.bento .col-tracking .column-body")[0]).toContain("margin-top: calc(-1 * var(--sp-2))");
});

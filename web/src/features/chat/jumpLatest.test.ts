import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the phone jump button reserves a full tap target without adding height to either chat", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const phone = css.match(/@media \(max-width: 720px\) \{[^{}]*\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(phone).toContain("min-width: var(--tap)");
  expect(phone).toContain("height: var(--tap)");
  expect(phone).toContain("margin-top: calc(-1 * (var(--tap) + var(--sp-3h)))");
});

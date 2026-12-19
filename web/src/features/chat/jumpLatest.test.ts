import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("ticket jump floats above the composer without reserving a row", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.ticket-jump \{[^}]*position: relative;[^}]*height: 0;/);
  expect(css).toMatch(/\.ticket-jump > \.jump-latest \{[^}]*position: absolute;[^}]*bottom: var\(--sp-/);
  const desktop = css.match(/\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(desktop).toContain("height: 36px");
  expect(desktop).toContain("flex: none");
  expect(desktop).not.toMatch(/position:|margin-top:/);
  const phone = css.match(/@media \(max-width: 720px\) \{[^{}]*\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(phone).toContain("min-width: var(--tap)");
  expect(phone).toContain("height: var(--tap)");
  expect(phone).not.toContain("margin-top:");
});

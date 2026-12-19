import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the jump button takes its own row at desktop and phone sizes", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const desktop = css.match(/\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(desktop).toContain("height: 36px");
  expect(desktop).toContain("flex: none");
  expect(desktop).not.toMatch(/position:|margin-top:/);
  const phone = css.match(/@media \(max-width: 720px\) \{[^{}]*\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(phone).toContain("min-width: var(--tap)");
  expect(phone).toContain("height: var(--tap)");
  expect(phone).not.toContain("margin-top:");
});

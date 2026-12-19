import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the phone jump button reserves a full tap target without adding height to either chat", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const phone = css.match(/@media \(max-width: 720px\) \{[^{}]*\.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(phone).toContain("min-width: var(--tap)");
  expect(phone).toContain("height: var(--tap)");
  expect(phone).toContain("margin-top: calc(-1 * (var(--tap) + var(--sp-3h)))");
});

test("the desktop ticket jump button cancels its height and the row gap so scrolling up stays neutral", () => {
  const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
  const desktop = css.match(/@media \(min-width: 721px\) \{[^{}]*\.panel-main \.jump-latest \{([^}]*)\}/)?.[1] ?? "";
  expect(css.match(/\.panel-main \.chat-log \{([^}]*)\}/)?.[1]).toContain("gap: var(--sp-4)");
  expect(css.match(/\.jump-latest \{([^}]*)\}/)?.[1]).toContain("height: 36px");
  expect(desktop).toContain("margin-top: calc(-1 * (var(--sp-7) + var(--sp-2) + var(--sp-4)))");
});

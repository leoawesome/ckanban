import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../../app/styles.css", import.meta.url), "utf8");
for (const selector of [".qc-title", ".qc-row-name"]) {
  test(`${selector} wraps even unbroken chat titles on phone and desktop`, () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, selectors]) => selectors.trim().endsWith(selector))
      .map(([, , body]) => body).join(" ");
    expect(rules).not.toMatch(/ellipsis|nowrap|line-clamp/);
    expect(rules).toContain("overflow-wrap: anywhere");
  });
}

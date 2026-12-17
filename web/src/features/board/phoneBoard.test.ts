import { expect, test } from "bun:test";

const css = await Bun.file(new URL("../../app/styles.css", import.meta.url)).text();
const phone = css.split("@media (max-width: 720px) {").find(section => section.includes(".col-tab-label"))!;
const list = /\.board > \.column > \.column-body \{([^}]+)\}/.exec(phone)?.[1];

test("phone cards scroll up to navigation with the last card's breathing room inside the list", () => {
  expect(phone).toMatch(/\.board \{[^}]*padding-block: 0;/);
  expect(phone).toMatch(/\.board > \.column \{[^}]*border-bottom-width: 0;/);
  expect(list).toContain("padding: var(--sp-4) 0 var(--sp-6)");
  expect(phone).toContain("env(safe-area-inset-bottom)");
});

test("phone columns hide the scrollbar and retain native vertical scrolling", () => {
  expect(css).toMatch(/\.column-body \{[^}]*overflow-y: auto;/);
  expect(list).toContain("scrollbar-width: none");
  expect(phone).toMatch(/\.column-body::-webkit-scrollbar \{ display: none; \}/);
});

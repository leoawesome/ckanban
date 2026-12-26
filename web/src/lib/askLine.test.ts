import { expect, test } from "bun:test";
import { cases } from "../../../test/fixtures/ask-line.json";
import { askLine } from "./askLine";

for (const [name, reply, ask] of cases as [string, string, string | null][]) {
  test(`the ask of a reply: ${name}`, () => expect(askLine(reply)).toBe(ask));
}

test("a very long ask is cut by letters, and a reply full of stars stays quick", () => {
  expect([...askLine(`**Shall I ${"🎂".repeat(300)}?**`)!].length).toBe(200);
  const bold = (n: number) => askLine(`**Shall I ${"字".repeat(n - 8)}**`);
  expect(bold(200)).toBe(`Shall I ${"字".repeat(192)}`);
  expect(bold(201)).toBe(`Shall I ${"字".repeat(191)}…`);
  const at = performance.now();
  askLine("**a ".repeat(3000) + "`".repeat(3000));
  expect(performance.now() - at).toBeLessThan(1000);
});

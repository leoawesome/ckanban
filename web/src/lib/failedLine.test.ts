import { expect, test } from "bun:test";
import cases from "../../../test/fixtures/failed-line.json";
import { failedLine } from "./failedLine";

test("why a run failed, as the server says it", () => {
  for (const [name, error, line] of cases.cases) expect(failedLine(error), name).toBe(line);
  expect([...failedLine("🎂".repeat(300))].length).toBe(200);
  expect(failedLine(null)).toBe("");
});

import { expect, test } from "bun:test";
import { cardPlan } from "./cardPlan";

test("Codex uses only its reported limits, even on mixed features", () => {
  const claude = { fiveHour: 16, week: 2 };
  const mixed = { claude, codex: { fiveHour: null, week: 7 } };
  expect(cardPlan(mixed, "codex")?.label).toBe("7% of Codex week");
  expect(cardPlan({ claude, codex: { fiveHour: 3, week: 7 } }, "codex")?.label).toBe("3% of Codex 5h");
  expect(cardPlan({ claude, codex: { fiveHour: 0, week: 7 } }, "codex")).toBeNull();
  expect(cardPlan({ claude }, "codex")).toBeNull();
  expect(cardPlan(mixed, "claude")?.label).toBe("16% of 5h");
});

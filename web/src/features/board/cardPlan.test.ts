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

test("a share above the whole 5-hour window shows the week, the hover keeps both", () => {
  const over = cardPlan({ claude: { fiveHour: 110, week: 12 } }, "claude")!;
  expect(over.label).toBe("12% of week");
  expect(`${over.label}${over.weekly}`).toBe("12% of week and 110% of 5h");
  expect(over.share).toBe(110);
  // A whole window is still a share of it; without a week's number it says what it knows.
  expect(cardPlan({ claude: { fiveHour: 100, week: 12 } }, "claude")).toMatchObject({ label: "100% of 5h", weekly: " and 12% of week" });
  expect(cardPlan({ claude: { fiveHour: 110, week: null } }, "claude")).toMatchObject({ label: "110% of 5h", weekly: "" });
  expect(cardPlan({ claude: { fiveHour: 110, week: 0 } }, "claude")?.label).toBe("110% of 5h");
  expect(cardPlan({ claude: { fiveHour: 0, week: 0 }, codex: { fiveHour: 140, week: 30 } }, "codex")).toMatchObject({ label: "30% of Codex week", weekly: " and 140% of Codex 5h" });
});

import { describe, expect, test } from "bun:test";
import { dollars, planOf, planPct, usdToPlanPct } from "./plan";

describe("planPct", () => {
  test("whole numbers from 10%, one decimal below, tiny and unknown", () => {
    expect(planPct(42.4)).toBe("42%");
    expect(planPct(10)).toBe("10%");
    expect(planPct(9.96)).toBe("10%");
    expect(planPct(6.54)).toBe("6.5%");
    expect(planPct(6)).toBe("6%");
    expect(planPct(0.1)).toBe("0.1%");
    expect(planPct(0.04)).toBe("<0.1%");
    expect(planPct(0)).toBe("0%");
    expect(planPct(null)).toBe("–");
    expect(planPct(undefined)).toBe("–");
    expect(planPct(Number.NaN)).toBe("–");
    expect(planPct(130)).toBe("130%");
  });
});

describe("dollars", () => {
  test("cents, tiny and unknown", () => {
    expect(dollars(4.123)).toBe("$4.12");
    expect(dollars(0.004)).toBe("<$0.01");
    expect(dollars(0)).toBe("$0.00");
    expect(dollars(null)).toBe("–");
  });
});

describe("planOf and usdToPlanPct", () => {
  test("reads a window and converts a limit", () => {
    expect(planOf({ claude: { fiveHour: 6, week: null } }, "fiveHour")).toBe(6);
    expect(planOf({ claude: { fiveHour: 6, week: null } }, "week")).toBeNull();
    expect(planOf(null, "week")).toBeNull();
    expect(usdToPlanPct(20, 1.5)).toBe(30);
    expect(usdToPlanPct(20, null)).toBeNull();
  });
});

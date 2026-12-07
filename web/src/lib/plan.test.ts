import { describe, expect, test } from "bun:test";
import { aboutPct, dollars, limitDollars, limitText, pctAndDollars, planOf, planPct, usdToPlanPct } from "./plan";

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

describe("limits: plan % with the dollars beside them", () => {
  test("about X%, falling back to dollars without a rate", () => {
    expect(aboutPct(20, 0.45)).toBe("about 9%");
    expect(aboutPct(20, null)).toBeNull();
    expect(limitDollars(20)).toBe("$20");
    expect(limitDollars(2.5)).toBe("$2.50");
    expect(pctAndDollars(2, 0.5)).toBe("about 1% ($2)");
    expect(pctAndDollars(2, null)).toBe("$2");
    expect(limitText(20, 0.45)).toBe("about 9% of your 5-hour window ($20)");
    expect(limitText(20, undefined)).toBe("$20");
  });
});

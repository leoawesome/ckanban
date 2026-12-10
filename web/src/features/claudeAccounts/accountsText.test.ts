import { describe, expect, test } from "bun:test";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import { cardAccountLine, chromeLimitLabel, chromeWaitText, outOfUsage, several, switchedText, topPercent, usageLine } from "./accountsText";

const u = (five: number, week: number, resetsAt: string | null = null) => ({
  fetchedAt: "2026-12-10T10:00:00Z",
  windows: [
    { key: "five_hour", label: "5-hour", percent: five, resetsAt },
    { key: "seven_day", label: "Week", percent: week, resetsAt: null },
  ],
});
const two: ClaudeAccountsState = {
  accounts: [
    { id: "default", name: "A", email: null, signedIn: null, usage: null },
    { id: "b", name: "B", email: "b@x", signedIn: true, usage: u(12, 30) },
  ],
  active: "b",
  chrome: "default",
};

describe("several Claude accounts", () => {
  test("one account shows nothing new", () => {
    expect(several({ ...two, accounts: [two.accounts[0]] })).toBe(false);
    expect(several(two)).toBe(true);
    expect(several(null)).toBe(false);
  });

  test("row lines", () => {
    expect(usageLine(two.accounts[1], u(12, 30))).toBe("5-hour 12% · week 30%");
    const at = new Date(2026, 11, 10, 14, 0).toISOString();
    expect(usageLine(two.accounts[0], u(100, 41, at), new Date(2026, 11, 10, 12, 0).getTime())).toBe("5-hour 100% · resets 14:00");
    expect(usageLine({ ...two.accounts[1], signedIn: false }, null)).toBe("Signed out");
    expect(usageLine({ ...two.accounts[1], usage: null }, null)).toBe("Checking usage…");
    expect(topPercent(u(12, 30))).toBe(30);
    expect(outOfUsage(u(100, 30))).toBe(true);
    expect(outOfUsage(u(99, 30))).toBe(false);
  });

  test("switch toast names Chrome's account", () => {
    expect(switchedText(two, "b")).toBe("New runs use B. Chrome tickets stay on A.");
    expect(switchedText(two, "default")).toBe("New runs use A.");
  });

  test("card lines", () => {
    expect(cardAccountLine({})).toBeNull();
    expect(cardAccountLine({ claudeAccount: { name: "B", chrome: false } })).toBe("Runs on B");
    expect(cardAccountLine({ claudeAccount: { name: "A", chrome: true } })).toBe("Uses Chrome · runs on A");
    const at = new Date(2026, 11, 10, 14, 0).toISOString();
    expect(chromeWaitText({ claudeAccount: { name: "A", chrome: true }, limit: { resetAt: at } }, new Date(2026, 11, 10, 12, 0).getTime()))
      .toBe("Waiting: Chrome's account A is out of usage. Starts at 14:00.");
    expect(chromeWaitText({ claudeAccount: { name: "B", chrome: false } })).toBeNull();
    expect(chromeLimitLabel({ claudeAccount: { name: "A", chrome: true }, limit: { resetAt: at } }, new Date(2026, 11, 10, 12, 0).getTime()))
      .toBe("Chrome's account A is out · starts 14:00");
    expect(chromeLimitLabel({ claudeAccount: null })).toBeNull();
  });
});

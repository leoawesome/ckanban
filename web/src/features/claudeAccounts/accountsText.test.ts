import { describe, expect, test } from "bun:test";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import { noChromeRunLine, accountSwapText, autoSwitchLine, cardAccountLine, chromeLimitLabel, chromeWaitText, chromeWhyText, continueAccount, continueOnLabel, otherAccount, runOnOtherHint, outOfUsage, several, switchedText, topPercent, usageLine } from "./accountsText";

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
  home: "default",
  auto: true,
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
    expect(cardAccountLine({ claudeAccount: { name: "A", chrome: true } })).toBe("Uses your Chrome · runs on A");
    const at = new Date(2026, 11, 10, 14, 0).toISOString();
    expect(chromeWaitText({ claudeAccount: { name: "A", chrome: true }, limit: { resetAt: at } })).toBe("Waiting for A: it uses your Chrome");
    expect(chromeWaitText({ claudeAccount: { name: "A", chrome: true }, limit: { resetAt: at, chrome: false } })).toBeNull();
    expect(chromeWaitText({ claudeAccount: null, limit: { resetAt: at, chrome: true } })).toBeNull();
    expect(chromeWaitText({ claudeAccount: { name: "B", chrome: false } })).toBeNull();
    expect(accountSwapText({ accountSwap: { from: "A", to: "B", at: new Date(2026, 11, 10, 17, 42).toISOString() } }, new Date(2026, 11, 10, 17, 50).getTime()))
      .toBe("A ran out at 17:42. Carrying on with B.");
    expect(autoSwitchLine(two)).toBe("When one runs out, use the next. Back to A when it resets.");
    expect(chromeLimitLabel({ claudeAccount: { name: "A", chrome: true }, limit: { resetAt: at } }, new Date(2026, 11, 10, 12, 0).getTime()))
      .toBe("Waiting for A · starts 14:00");
    expect(chromeLimitLabel({ claudeAccount: null })).toBeNull();
  });
});

describe("Continue on B", () => {
  const acc = (id: string, name: string, extra: object = {}) => ({ id, name, email: null, signedIn: true, usage: null, ...extra });
  const base = { active: "default", chrome: "default", home: "default", auto: true };
  test("picks the account new runs use unless it is Chrome's, else the first with usage left", () => {
    expect(otherAccount({ ...base, accounts: [acc("default", "A"), acc("b", "B")] })?.name).toBe("B");
    expect(otherAccount({ ...base, active: "c", accounts: [acc("default", "A"), acc("b", "B"), acc("c", "C")] })?.name).toBe("C");
    expect(otherAccount({ ...base, accounts: [acc("default", "A"), acc("b", "B", { usage: u(100, 10) }), acc("c", "C")] })?.name).toBe("C");
    expect(otherAccount({ ...base, accounts: [acc("default", "A"), acc("b", "B", { signedIn: false })] })).toBeNull();
    expect(otherAccount({ ...base, accounts: [acc("default", "A")] })).toBeNull();
    expect(otherAccount(null)).toBeNull();
  });
  test("words", () => {
    expect(runOnOtherHint("B")).toBe("This chat keeps running on B, without Claude in Chrome, until you switch back.");
    expect(continueOnLabel("B")).toBe("Continue on B");
    expect(chromeWhyText("browser")).toBe("It is set to use your own Chrome, and Claude in Chrome works only on that account.");
    // Old waits' reasons no longer keep a ticket on Chrome's account.
    expect(chromeWhyText("used")).toBeNull();
    expect(chromeWhyText(undefined)).toBeNull();
  });
  test("any Claude limit wait on another account can continue on B", () => {
    const s = { ...base, accounts: [acc("default", "A"), acc("b", "B")] };
    expect(continueAccount({ outcome: "limit", limit: { account: "default" } }, s)?.name).toBe("B");
    expect(continueAccount({ outcome: "limit", limit: { account: "b" } }, s)).toBeNull();
    expect(continueAccount({ outcome: "limit", limit: { account: "default", provider: "codex" } }, s)).toBeNull();
    expect(continueAccount({ outcome: "limit", limit: {} }, s)).toBeNull();
    expect(continueAccount({ outcome: "done", limit: { account: "default" } }, s)).toBeNull();
    expect(continueAccount({ outcome: "limit", limit: { account: "default" } }, { ...base, accounts: [acc("default", "A")] })).toBeNull();
  });
});

describe("Running on B line", () => {
  const acc = (id: string, name: string) => ({ id, name, email: null, signedIn: true, usage: null });
  const s = { active: "default", chrome: "default", home: "default", auto: true, accounts: [acc("default", "A"), acc("b", "B")] };
  test("names the chosen account and Chrome's", () => {
    expect(noChromeRunLine({ noChromeRun: { account: "b", chrome: true } }, s)).toEqual({ on: "B", chrome: "A", noChrome: true });
  });
  test("says without Claude in Chrome only for a choice made on a Chrome wait", () => {
    expect(noChromeRunLine({ noChromeRun: { account: "b", chrome: false } }, s)?.noChrome).toBe(false);
    // The saved flag wins over the ticket's Chrome pick.
    expect(noChromeRunLine({ noChromeRun: { account: "b", chrome: false }, browsers: [{ kind: "chrome" }] }, s)?.noChrome).toBe(false);
  });
  test("older choices without the flag: only a ticket that picked Chrome", () => {
    expect(noChromeRunLine({ noChromeRun: { account: "b" } }, s)?.noChrome).toBe(false);
    expect(noChromeRunLine({ noChromeRun: { account: "b" }, browsers: [{ kind: "board" }] }, s)?.noChrome).toBe(false);
    expect(noChromeRunLine({ noChromeRun: { account: "b" }, browsers: [{ kind: "chrome" }] }, s)?.noChrome).toBe(true);
    expect(noChromeRunLine({ noChromeRun: { account: "b" }, chrome: "Personal" }, s)?.noChrome).toBe(true);
  });
  test("hidden with none chosen or one account", () => {
    expect(noChromeRunLine({ noChromeRun: null }, s)).toBeNull();
    expect(noChromeRunLine({}, s)).toBeNull();
    expect(noChromeRunLine({ noChromeRun: { account: "b" } }, { ...s, accounts: [acc("default", "A")] })).toBeNull();
    expect(noChromeRunLine({ noChromeRun: { account: "b" } }, null)).toBeNull();
  });
});

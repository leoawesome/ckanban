import { describe, expect, test } from "bun:test";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import { accountsNote, accountWarning, aiSummary, changes, checksSummary, generalSummary, problemText, toolsSummary, unsavedText, workSummary, type FieldMap } from "./boardSettingsText";

describe("unsaved changes", () => {
  const opened: FieldMap = {
    name: { section: "general", value: "app" },
    model: { section: "ai", value: "" },
    copyFiles: { section: "work", value: [".env"] },
    cap: { section: "checks", value: "" },
  };
  test("nothing changed", () => {
    expect(changes(opened, { ...opened })).toEqual({ count: 0, sections: [] });
  });
  test("counts each changed setting and lists its sections in side-list order", () => {
    const now: FieldMap = { ...opened, cap: { section: "checks", value: "5" }, name: { section: "general", value: "app2" }, copyFiles: { section: "work", value: [".env", ".env.local"] } };
    expect(changes(opened, now)).toEqual({ count: 3, sections: ["general", "work", "checks"] });
  });
  test("a value changed back is not a change", () => {
    expect(changes(opened, { ...opened, copyFiles: { section: "work", value: [".env"] } }).count).toBe(0);
  });
  test("footer words", () => {
    expect(unsavedText(1)).toBe("1 unsaved change");
    expect(unsavedText(4)).toBe("4 unsaved changes");
    expect(problemText({ section: "checks", text: "Fix the spending cap" })).toBe("Fix the spending cap in Checks and limits.");
  });
});

describe("side list summaries", () => {
  test("each section", () => {
    expect(generalSummary("rocketbots", true, "Mac")).toBe("rocketbots · Mac stays awake");
    expect(generalSummary(" ", false, "computer")).toBe("No name · computer can sleep");
    expect(aiSummary("Claude", 4)).toBe("New tickets on Claude · 4 AIs");
    expect(aiSummary("Codex", 1)).toBe("New tickets on Codex · 1 AI");
    expect(workSummary(false, false, "npm ci\nnpm run build")).toBe("Own copy each · npm ci");
    expect(workSummary(false, true, "")).toBe("Own copy each");
    expect(workSummary(true, true, "npm ci")).toBe("In your folder · one at a time");
    expect(checksSummary("", null)).toBe("No done check · no spending cap");
    expect(checksSummary("npm test", 5)).toBe("Done check on · $5 cap per run");
    expect(toolsSummary(true, "all", 0)).toBe("Artifacts on · all connectors");
    expect(toolsSummary(false, "some", 1)).toBe("Artifacts off · 1 connector");
    expect(toolsSummary(true, "none", 3)).toBe("Artifacts on · no connectors");
  });
});

describe("Claude accounts in the card", () => {
  const u = (five: number, week: number, resetsAt: string | null) => ({
    fetchedAt: "2026-12-10T10:00:00Z",
    windows: [
      { key: "five_hour", label: "5-hour", percent: five, resetsAt: null },
      { key: "seven_day", label: "Week", percent: week, resetsAt },
    ],
  });
  test("used-up line only when a window is full", () => {
    expect(accountWarning(u(30, 50, null))).toBeNull();
    expect(accountWarning(null)).toBeNull();
    const at = new Date(2026, 11, 10, 14, 0).toISOString();
    expect(accountWarning(u(30, 100, at), new Date(2026, 11, 10, 12, 0).getTime())).toBe("Used up. Resets 14:00.");
    expect(accountWarning(u(100, 20, null))).toBe("Used up.");
  });
  test("note under the accounts", () => {
    const acc = (id: string, name: string) => ({ id, name, email: null, signedIn: true, usage: null });
    const s: ClaudeAccountsState = { accounts: [acc("default", "A"), acc("b", "B")], active: "b", chrome: "default", home: "default", auto: true };
    expect(accountsNote(s)).toBe("New runs move to another account by themselves when one runs out. Accounts are shared by every board.");
    expect(accountsNote({ ...s, auto: false })).toBe("New runs stay on the account in use (switching by itself is off). Accounts are shared by every board.");
    expect(accountsNote({ ...s, accounts: [acc("default", "A")] })).toBe("Accounts are shared by every board.");
  });
});

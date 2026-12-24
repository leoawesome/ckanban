import { expect, test } from "bun:test";
import type { ClaudeAccount } from "../../lib/api/types/claudeSignin";
import { accountTag, accountUsage, cantSwitch, isFull, nameInText } from "./claudeAccountsText";

const now = Date.parse("2026-12-24T15:00:00");
const at = (h: number) => new Date(now + h * 3600_000).toISOString();
const account = (over: Partial<ClaudeAccount> = {}): ClaudeAccount => ({
  id: "default", name: "Main account", main: true, email: null, signedIn: true, chosen: true, inUse: true, fullUntil: null,
  usage: { windows: [{ key: "five_hour", percent: 12.4, resetsAt: at(3) }, { key: "seven_day", percent: 41, resetsAt: at(90) }] }, ...over,
});

test("an account's usage line: both windows, the reset only while it is full", () => {
  expect(accountUsage(account(), now)).toBe("5h 12% · week 41%");
  expect(accountUsage(account({ fullUntil: at(4) }), now)).toBe("5h 12% · week 41% · Resets 19:00");
  expect(accountUsage(account({ fullUntil: at(-1) }), now)).toBe("5h 12% · week 41%");
  expect(accountUsage(account({ usage: null }), now)).toBe("No usage numbers yet");
  // Numbers from before the reset.
  expect(accountUsage(account({ usage: { windows: [{ key: "five_hour", percent: 100, resetsAt: at(-1) }] } }), now)).toBe("5h 0%");
});

test("the mark: Full first, then In use, nothing for a signed-out one", () => {
  expect(accountTag(account(), now)?.label).toBe("In use");
  expect(accountTag(account({ fullUntil: at(1) }), now)?.label).toBe("Full");
  expect(accountTag(account({ inUse: false }), now)).toBeNull();
  expect(accountTag(account({ signedIn: false }), now)).toBeNull();
  expect(isFull(account({ fullUntil: at(-1) }), now)).toBe(false);
  expect(nameInText("Second account")).toBe("second account");
});

test("says when the switch can't do its work: on, and fewer than two accounts signed in", () => {
  const list = (auto: boolean, ...signedIn: (boolean | null)[]) =>
    ({ auto, accounts: signedIn.map((s, i) => account({ id: String(i), name: ["Main account", "Second account", "Third account"][i], signedIn: s })) });
  expect(cantSwitch(list(true, true, false))).toEqual({ row: "Second account signed out", help: "Can't switch now: only one account is signed in." });
  expect(cantSwitch(list(true, false, true))?.row).toBe("Main account signed out");
  expect(cantSwitch(list(true, false, false))).toEqual({ row: "2 accounts signed out", help: "Can't switch now: no account is signed in." });
  expect(cantSwitch(list(true, true, false, false))?.row).toBe("2 accounts signed out");
  // Two can take turns, the switch is off, a sign-in isn't known yet, or there is only one account.
  for (const l of [list(true, true, true), list(true, true, true, false), list(false, true, false), list(true, true, null), list(true, null, false), list(true, false)]) expect(cantSwitch(l)).toBeNull();
});

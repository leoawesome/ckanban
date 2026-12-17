import { expect, test } from "bun:test";
import { claudeRows, foldMeters, meterPercent, meterSays, meterText, meterTip, moreUsageAlert, noteText, otherRows, resetWords, rowChips, runsLine, cellReset, settleRows, switchWarning, type PlanRow } from "./planRows";
import { switchedText } from "../claudeAccounts/accountsText";
import type { ClaudeAccountsState } from "../../lib/api/types/claudeAccounts";
import type { ProviderInfo } from "../../lib/api/types/providers";
import type { UsageResult } from "./usage";

// Local times, so the words match on any time zone. "Now" is Fri 11 Dec 2026 23:00.
const NOW = new Date(2026, 11, 11, 23, 0).getTime();
const at = (d: number, h: number, m: number, month = 11, y = 2026) => new Date(y, month, d, h, m).toISOString();

const win = (key: string, percent: number, resetsAt: string | null, label = key) => ({ key, label, percent, resetsAt });
const usage = (...windows: ReturnType<typeof win>[]): UsageResult => ({ windows, fetchedAt: new Date(NOW).toISOString() });

const A = usage(win("five_hour", 30, at(12, 0, 29)), win("seven_day", 100, at(13, 2, 59)));
const accounts = (over: Partial<ClaudeAccountsState> = {}): ClaudeAccountsState => ({
  accounts: [
    { id: "b", name: "B", email: "b@x", signedIn: true, usage: usage(win("five_hour", 46, at(12, 1, 40)), win("seven_day", 37, at(13, 23, 0))) },
    { id: "default", name: "A", email: null, signedIn: null, usage: null },
  ],
  active: "b", chrome: "b", home: "default", auto: true, ...over,
});

const provider = (id: string, name: string, windows: { label: string; usedPercent: number; resetsAt: string | null }[], plan: string | null = null): ProviderInfo =>
  ({ id, name, installed: true, signedIn: true, account: null, plan, models: [], capabilities: {} as ProviderInfo["capabilities"],
    usage: { kind: "plan", plan, windows: windows.map((w, i) => ({ id: String(i), ...w })) } }) as ProviderInfo;

test("reset words: clock and countdown within a day, weekday within a week, a date beyond", () => {
  expect(resetWords(at(12, 0, 29), NOW)).toBe("00:29 · in 1h 29m");
  expect(resetWords(at(13, 23, 0), NOW)).toBe("Sun 23:00");
  expect(resetWords(at(18, 4, 3), NOW)).toBe("Fri 18 Dec 04:03");
  expect(resetWords(at(19, 4, 3), NOW)).toBe("Sat 19 Dec 04:03");
  expect(resetWords(at(8, 11, 17, 0, 2027), NOW)).toBe("8 Jan 11:17");
  expect(resetWords(null, NOW)).toBeNull();
  expect(resetWords(at(11, 22, 0), NOW)).toBeNull(); // passed: never "now"
  expect(cellReset({ label: "Week", word: "week", percent: 100, resetsAt: at(13, 2, 59) }, NOW)).toBe("Back Sun 02:59");
});

test("reset words count calendar days: a weekday alone never means next week", () => {
  const now = new Date(2026, 11, 11, 23, 42).getTime(); // Fri 11 Dec 23:42 local
  expect(resetWords(at(18, 4, 3), now)).toBe("Fri 18 Dec 04:03"); // same weekday as today, 6 days 4 hours away
  expect(resetWords(at(17, 23, 0), now)).toBe("Thu 23:00");
  expect(resetWords(at(12, 5, 0), now)).toBe("05:00 · in 5h 18m");
  expect(resetWords(at(13, 2, 59), now)).toBe("Sun 02:59");
  expect(resetWords(at(25, 23, 0), now)).toBe("Fri 25 Dec 23:00"); // 14 days
  expect(resetWords(at(26, 1, 0), now)).toBe("26 Dec 01:00"); // 15 days
  expect(resetWords(at(8, 11, 17, 0, 2027), now)).toBe("8 Jan 11:17");
  // Tomorrow but more than 24 hours away (early in the day): weekday alone.
  expect(resetWords(at(12, 9, 0), new Date(2026, 11, 11, 1, 0).getTime())).toBe("Sat 09:00");
  // A full window's "Back" line follows the same rule.
  expect(cellReset({ label: "Week", word: "week", percent: 100, resetsAt: at(18, 4, 3) }, now)).toBe("Back Fri 18 Dec 04:03");
});

test("Claude rows: one per account in letter order, A's numbers from /api/usage", () => {
  const rows = claudeRows(accounts(), A, null);
  expect(rows.map((r) => r.name)).toEqual(["Claude A", "Claude B"]);
  expect(rows[0].long?.percent).toBe(100);
  expect(rows[1].inUse && rows[1].chrome).toBe(true);
  expect(rowChips(rows[0]).map((c) => c.text)).toEqual(["Week full"]);
  expect(rowChips(rows[1]).map((c) => c.text)).toEqual(["In use", "Chrome"]);
  expect(meterText(rows[0])).toBe("Full");
  expect(meterText(rows[1])).toBe("46%");
  expect(meterSays(rows[1])).toBe("Claude B 46%, in use, Chrome");
});

test("one account is one Claude row; the board's kept totals win over the page-open numbers", () => {
  const plan = { plans: { claude: { fiveHour: { utilization: 41, resetsAt: null, pctPerUsd: null }, week: { utilization: null, resetsAt: null, pctPerUsd: null } } }, working: 0, fetchedAt: null };
  const [r] = claudeRows(null, A, plan);
  expect(r.name).toBe("Claude");
  expect(r.short?.percent).toBe(41);
  expect(r.short?.resetsAt).toBe(at(12, 0, 29));
});

test("a per-model week is no column: it counts in the meter and is a chip from 80%", () => {
  const [r] = claudeRows(null, usage(win("five_hour", 10, null), win("seven_day", 20, null), win("seven_day_opus", 85, null)), null);
  expect(r.extra.map((c) => c.label)).toEqual(["Opus week"]);
  expect(meterPercent(r)).toBe(85);
  expect(rowChips(r).map((c) => c.text)).toEqual(["Opus week 85%"]);
});

test("other AIs: Week or Month from the window, plan name, signed-out or empty ones left out", () => {
  const list = [
    provider("claude", "Claude", []),
    provider("codex", "Codex", [{ label: "5 hour", usedPercent: 0, resetsAt: at(12, 3, 58) }, { label: "weekly", usedPercent: 6, resetsAt: at(15, 0, 33) }], "team"),
    provider("gemini", "Gemini", [{ label: "weekly", usedPercent: 35.87, resetsAt: at(18, 4, 3) }]),
    provider("grok", "Grok", [{ label: "monthly", usedPercent: 6.1, resetsAt: at(8, 11, 17, 0, 2027) }]),
  ];
  const rows = otherRows(list, NOW);
  expect(rows.map((r) => [r.name, r.short?.label ?? null, r.long?.label, r.plan])).toEqual([
    ["Codex", "5h", "Week", "ChatGPT Team"], ["Gemini", null, "Week", null], ["Grok", null, "Month", null],
  ]);
  expect(meterText(rows[1])).toBe("36%");
});

test("tooltip names the role and each window; Chrome's full account says Chrome tickets wait", () => {
  const rows = claudeRows(accounts({ active: "b", chrome: "default" }), A, null);
  const tip = meterTip(rows[0], NOW);
  expect(tip.title).toBe("Claude A · Chrome");
  expect(tip.lines).toEqual(["5-hour: 30%, resets 00:29 · in 1h 29m", "Week: 100%, back Sun 02:59", "Chrome tickets wait until it is back."]);
  expect(meterTip(rows[1], NOW).title).toBe("Claude B · In use for new runs");
});

test("more than 6 meters fold into +N; rows without numbers get no meter", () => {
  const row = (n: number, p: number | null): PlanRow => ({ key: String(n), bot: "codex", name: `X${n}`, letter: null, plan: null, accountId: null, inUse: false, chrome: false, signedOut: false,
    short: p === null ? null : { label: "5h", word: "5-hour", percent: p, resetsAt: null }, long: null, extra: [] });
  const rows = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n, n));
  expect(foldMeters(rows).shown).toHaveLength(6);
  expect(foldMeters(rows).more).toBe(2);
  expect(foldMeters([row(1, null), row(2, 5)])).toEqual({ shown: [row(2, 5)], more: 0 });
});

test("note: home full and runs moved, every account full, nothing to say", () => {
  const s = accounts();
  expect(noteText(claudeRows(s, A, null), s, NOW)).toBe("A's week is used up. New runs use B until Sun 02:59, then go back to A.");
  const allFull = accounts({ accounts: [{ ...s.accounts[0], usage: usage(win("five_hour", 100, at(12, 1, 40))) }, s.accounts[1]] });
  expect(noteText(claudeRows(allFull, A, null), allFull, NOW)).toBe("Every Claude account is full. Claude tickets wait until 01:40.");
  const fine = usage(win("five_hour", 10, null), win("seven_day", 20, null));
  expect(noteText(claudeRows(s, fine, null), s, NOW)).toBeNull();
  expect(noteText(claudeRows(null, A, null), null, NOW)).toBe("Claude's week is used up. Claude tickets wait until Sun 02:59.");
});

test("note: the account in use is full, with Switch by itself on or off", () => {
  const free = usage(win("five_hour", 10, at(12, 0, 29)), win("seven_day", 20, at(14, 9, 0)));
  const bFull = (over: Partial<ClaudeAccountsState> = {}) => {
    const s = accounts({ home: "b", ...over });
    return { ...s, accounts: [{ ...s.accounts[0], usage: usage(win("five_hour", 46, at(12, 1, 40)), win("seven_day", 100, at(13, 23, 0))) }, s.accounts[1]] };
  };
  const on = bFull();
  expect(noteText(claudeRows(on, free, null), on, NOW)).toBe("B's week is used up. New runs move to A by themselves.");
  const off = bFull({ auto: false });
  expect(noteText(claudeRows(off, free, null), off, NOW)).toBe("B's week is used up. New Claude runs wait until Sun 23:00: tap another account to switch.");
  // Every account full: Switch by itself has nowhere to go.
  expect(noteText(claudeRows(on, A, null), on, NOW)).toBe("Every Claude account is full. Claude tickets wait until Sun 02:59.");
});

test("note: Switch by itself names the next account in list order with room, as the server picks it", () => {
  const full = usage(win("five_hour", 100, at(12, 1, 40)));
  const room = usage(win("five_hour", 20, at(12, 1, 40)));
  const acct = (id: string, name: string, u: UsageResult | null, signedIn: boolean | null = true) => ({ id, name, email: null, signedIn, usage: u });
  // List A, B, C, D; C in use and full; D full, A (default) has room, B has room: wraps past D to A.
  const s: ClaudeAccountsState = {
    accounts: [acct("default", "A", null, null), acct("b", "B", room), acct("c", "C", full), acct("d", "D", full)],
    active: "c", chrome: "c", home: "c", auto: true,
  };
  expect(noteText(claudeRows(s, room, null), s, NOW)).toBe("C's 5-hour is used up. New runs move to A by themselves.");
  // A full too: B next. A signed-out account is skipped.
  const s2: ClaudeAccountsState = { ...s, accounts: [acct("default", "A", null, null), acct("b", "B", room), acct("c", "C", full), acct("d", "D", room, false)] };
  expect(noteText(claudeRows(s2, full, null), s2, NOW)).toBe("C's 5-hour is used up. New runs move to B by themselves.");
});

test("runs line names what is above 0", () => {
  expect(runsLine({ runs: 6, slots: 5, queued: 0, agents: 0, awake: true })).toBe("5 tickets working · 6 runs · Mac kept awake");
  expect(runsLine({ runs: 1, slots: 1, queued: 2, agents: 1, awake: false })).toBe("1 ticket working · 1 run · 2 waiting for the folder · 1 huddle teammate");
  expect(runsLine({ runs: 0, slots: 0, queued: 0, agents: 0, awake: false })).toBe("Nothing running");
});

test("More dot: the account in use or Chrome's is full, or another AI is; a full spare account is not", () => {
  const s = accounts();
  expect(moreUsageAlert(claudeRows(s, A, null))).toBeNull();
  expect(moreUsageAlert(claudeRows(accounts({ chrome: "default" }), A, null))).toBe("Claude A is full");
  const codex = otherRows([provider("codex", "Codex", [{ label: "5 hour", usedPercent: 100, resetsAt: null }])], NOW);
  expect(moreUsageAlert(codex)).toBe("Codex is full");
});

// Fri 12 Dec 00:30: B's 5-hour window reset at 00:29, but the saved numbers still say 100%.
const AFTER = new Date(2026, 11, 12, 0, 30).getTime();
const bReset = () => {
  const s = accounts();
  return { ...s, accounts: [{ ...s.accounts[0], usage: usage(win("five_hour", 100, at(12, 0, 29)), win("seven_day", 37, at(13, 23, 0))) }, s.accounts[1]] };
};

test("a 100% window whose reset passed is not full and reads Reset, updating", () => {
  const s = bReset();
  const b = settleRows(claudeRows(s, A, null), AFTER)[1];
  expect(b.short).toMatchObject({ percent: 0, reset: true });
  expect(cellReset(b.short!, AFTER)).toBe("Reset, updating");
  expect(cellReset({ label: "5h", word: "5-hour", percent: 100, resetsAt: at(12, 0, 29) }, AFTER)).toBe("Reset, updating");
  expect(rowChips(b).map((c) => c.text)).toEqual(["In use", "Chrome"]);
  expect(meterPercent(b)).toBe(37);
  expect(meterText(b)).toBe("37%");
  expect(meterSays(b)).toBe("Claude B 37%, in use, Chrome");
  expect(meterTip(b, AFTER).lines).toContain("5-hour: 0%, reset, updating");
  // Before the reset time it is still full.
  expect(rowChips(settleRows(claudeRows(s, A, null), NOW)[1]).map((c) => c.text)).toContain("5-hour full");
  // Another AI's passed window too.
  const codex = otherRows([provider("codex", "Codex", [{ label: "5 hour", usedPercent: 100, resetsAt: at(12, 0, 29) }])], AFTER)[0];
  expect(codex.short).toMatchObject({ percent: 0, reset: true });
  expect(cellReset(codex.short!, AFTER)).toBe("Reset, updating");
});

test("note: no 'every account full' when one account's window has reset, and never 'now'", () => {
  const s = bReset();
  const allFull = { ...s, accounts: [s.accounts[0], { ...s.accounts[1] }] };
  // A's week full, B's 5-hour "full" but reset: B has room, so the note is the home-full one.
  const note = noteText(settleRows(claudeRows(allFull, A, null), AFTER), allFull, AFTER);
  expect(note).toBe("A's week is used up. New runs use B until Sun 02:59, then go back to A.");
  // Before the reset it read "every account full".
  expect(noteText(claudeRows(allFull, A, null), allFull, NOW)).toBe("Every Claude account is full. Claude tickets wait until 00:29.");
  // One account whose full window reset: no note at all, and no "now" wording anywhere.
  const one = usage(win("five_hour", 100, at(12, 0, 29)), win("seven_day", 40, at(13, 2, 59)));
  const rows = settleRows(claudeRows(null, one, null), AFTER);
  expect(noteText(rows, null, AFTER)).toBeNull();
  const words = [noteText(claudeRows(null, one, null), null, AFTER), ...rows.flatMap((r) => [...meterTip(r, AFTER).lines, ...[r.short, r.long].map((c) => c && cellReset(c, AFTER))])];
  for (const w of words) expect(w ?? "").not.toMatch(/\bnow\b/);
});

test("More dot ignores a reset window", () => {
  const s = bReset();
  expect(moreUsageAlert(claudeRows(s, A, null))).toBe("Claude B is full");
  expect(moreUsageAlert(settleRows(claudeRows(s, A, null), AFTER))).toBeNull();
  const codex = [provider("codex", "Codex", [{ label: "5 hour", usedPercent: 100, resetsAt: at(12, 0, 29) }])];
  expect(moreUsageAlert(otherRows(codex, NOW))).toBe("Codex is full");
  expect(moreUsageAlert(otherRows(codex, AFTER))).toBeNull();
});

test("Switch by itself picks an account whose full window has reset", () => {
  const full = usage(win("five_hour", 100, at(12, 3, 0)));
  const wasFull = usage(win("five_hour", 100, at(12, 0, 29)));
  const acct = (id: string, name: string, u: UsageResult | null, signedIn: boolean | null = true) => ({ id, name, email: null, signedIn, usage: u });
  // C in use and full; D's 5-hour "full" but reset at 00:29; A (default) full.
  const s: ClaudeAccountsState = {
    accounts: [acct("default", "A", null, null), acct("b", "B", full), acct("c", "C", full), acct("d", "D", wasFull)],
    active: "c", chrome: "c", home: "c", auto: true,
  };
  expect(noteText(settleRows(claudeRows(s, full, null), AFTER), s, AFTER)).toBe("C's 5-hour is used up. New runs move to D by themselves.");
});

test("switch toast: picking a full account says what new runs do next", () => {
  // After the pick: A is in use and home. A's week is full until Sun 02:59, B has room, Chrome is on B.
  const toast = (s: ClaudeAccountsState, aUsage: UsageResult, now = NOW) =>
    switchedText(s, "default", switchWarning(claudeRows(s, aUsage, null), s, "default", now));
  const off = accounts({ active: "default", home: "default", auto: false });
  expect(toast(off, A)).toBe("New runs use A. A's week is full, so Claude tickets wait until Sun 02:59. Chrome tickets stay on B.");
  // Switch by itself on: the first run on A hits the limit and the board moves new runs to B (Accounts::ran_out).
  const on = accounts({ active: "default", home: "default", auto: true });
  expect(toast(on, A)).toBe("New runs use A. A's week is full, so new runs move to B by themselves. Chrome tickets stay on B.");
  // A is Chrome's account too: Chrome tickets can't move, they wait.
  const onChromeA = accounts({ active: "default", home: "default", chrome: "default", auto: true });
  expect(toast(onChromeA, A)).toBe("New runs use A. A's week is full, so new runs move to B by themselves. Chrome tickets wait until Sun 02:59.");
  // On, but B is full too: nowhere to move, so they wait.
  const bFull = accounts({ active: "default", home: "default", auto: true });
  bFull.accounts[0] = { ...bFull.accounts[0], usage: usage(win("five_hour", 100, at(12, 1, 40)), win("seven_day", 37, at(13, 23, 0))) };
  expect(toast(bFull, A)).toBe("New runs use A. A's week is full, so Claude tickets wait until Sun 02:59. Chrome tickets stay on B.");
  // A with room: no warning.
  const fine = usage(win("five_hour", 30, at(12, 0, 29)), win("seven_day", 60, at(13, 2, 59)));
  expect(toast(off, fine)).toBe("New runs use A. Chrome tickets stay on B.");
  // A's full week has passed its reset time ("Reset, updating"): not full, no warning.
  expect(toast(off, A, new Date(2026, 11, 13, 3, 0).getTime())).toBe("New runs use A. Chrome tickets stay on B.");
  // Picking B (room left) on the same board: unchanged.
  const toB = accounts({ active: "b", home: "b" });
  expect(switchedText(toB, "b", switchWarning(claudeRows(toB, A, null), toB, "b", NOW))).toBe("New runs use B.");
});

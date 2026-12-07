import { expect, test } from "bun:test";
import type { Store } from "../../lib/drafts";
import type { RecapAnswer, RecapRow } from "../../lib/api/types/recap";
import { AWAY_MS, ON_KEY, SEEN_KEY, awayFor, checkRecap, groupRows, lastSeen, manyBoards, moreCount, needsAction, recapOn, recapSubtitle, setRecapOn } from "./recap";

function memStore(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
    key: (i) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  };
}

const row = (over: Partial<RecapRow>): RecapRow => ({
  profile: "a", profileName: "A", id: "t_1", title: "T", status: "review", group: "finished", line: "", at: null, changedAt: "", ...over,
});

const answer = (total: number) => ({ total }) as RecapAnswer;

test("away: a first visit shows nothing; back within an hour shows nothing; after more than an hour it asks since the last seen time once", async () => {
  const s = memStore();
  const t0 = 1_800_000_000_000;
  const asked: string[] = [];
  const ask = async (since: string) => { asked.push(since); return answer(3); };
  expect(await checkRecap(s, t0, ask)).toBeNull();
  expect(lastSeen(s)).toBe(t0);
  expect(await checkRecap(s, t0 + AWAY_MS, ask)).toBeNull();
  const t1 = t0 + AWAY_MS;
  expect(await checkRecap(s, t1 + AWAY_MS + 1, ask)).toEqual({ answer: answer(3), awayMs: AWAY_MS + 1 });
  expect(asked).toEqual([new Date(t1).toISOString()]);
  // The same return doesn't show it twice.
  expect(await checkRecap(s, t1 + AWAY_MS + 2, ask)).toBeNull();
  // A broken saved value counts as a first visit.
  s.setItem(SEEN_KEY, "nope");
  expect(await checkRecap(s, t1 + 10 * AWAY_MS, ask)).toBeNull();
  expect(await checkRecap(null, Date.now(), ask)).toBeNull();
  expect(asked.length).toBe(1);
});

test("away: a failed request keeps the seen time so the next check asks again; an empty answer counts as seen", async () => {
  const s = memStore();
  const t0 = 1_800_000_000_000;
  await checkRecap(s, t0, async () => answer(0));
  const back = t0 + 2 * AWAY_MS;
  await expect(checkRecap(s, back, async () => { throw new Error("offline"); })).rejects.toThrow("offline");
  expect(lastSeen(s)).toBe(t0);
  expect(await checkRecap(s, back + 60_000, async () => answer(2))).toEqual({ answer: answer(2), awayMs: 2 * AWAY_MS + 60_000 });
  expect(lastSeen(s)).toBe(back + 60_000);
  // Empty: nothing to show, but the return is used up.
  const later = back + 5 * AWAY_MS;
  expect(await checkRecap(s, later, async () => answer(0))).toBeNull();
  expect(lastSeen(s)).toBe(later);
  // Turned off: no request, the time just moves on.
  setRecapOn(s, false);
  let called = false;
  expect(await checkRecap(s, later + 3 * AWAY_MS, async () => { called = true; return answer(1); })).toBeNull();
  expect(called).toBe(false);
  expect(lastSeen(s)).toBe(later + 3 * AWAY_MS);
});

test("the switch is on by default and saved per device", () => {
  const s = memStore();
  expect(recapOn(s)).toBe(true);
  setRecapOn(s, false);
  expect(s.data.get(ON_KEY)).toBe("0");
  expect(recapOn(s)).toBe(false);
  setRecapOn(s, true);
  expect(s.data.has(ON_KEY)).toBe(false);
  expect(recapOn(null)).toBe(true);
});

test("texts: how long away and the line under the title", () => {
  expect(awayFor(192 * 60_000)).toBe("3 h 12 min");
  expect(awayFor(60 * 60_000)).toBe("1 h");
  expect(awayFor(52 * 3600_000)).toBe("2 d 4 h");
  expect(awayFor(48 * 3600_000)).toBe("2 d");
  expect(recapSubtitle({ total: 7, boards: 3 }, 192 * 60_000)).toBe("3 h 12 min ago · 7 tickets moved on 3 boards");
  expect(recapSubtitle({ total: 1, boards: 1 }, 61 * 60_000)).toBe("1 h 1 min ago · 1 ticket moved");
});

test("groups keep the window's order and drop empty ones; buttons and the rest", () => {
  const rows = [row({ id: "w", group: "working" }), row({ id: "n", group: "needs" }), row({ id: "f", group: "finished", profile: "b" })];
  expect(groupRows(rows).map((g) => [g.label, g.rows.map((r) => r.id)])).toEqual([["Needs you", ["n"]], ["Finished", ["f"]], ["Still working", ["w"]]]);
  expect(groupRows([row({ group: "working" })]).map((g) => g.group)).toEqual(["working"]);
  const att = (kind: "review" | "questions" | "failed") => ({ kind, label: "x", since: "2026-01-01" });
  expect(needsAction(row({ group: "needs", attention: att("review") }))).toBe("Review");
  expect(needsAction(row({ group: "needs", attention: att("questions") }))).toBe("Answer");
  expect(needsAction(row({ group: "needs", attention: att("failed") }))).toBe("Open");
  expect(moreCount({ total: 40, tickets: rows })).toBe(37);
  expect(manyBoards(rows)).toBe(true);
  expect(manyBoards([row({}), row({ id: "2" })])).toBe(false);
});

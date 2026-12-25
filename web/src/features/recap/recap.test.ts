import { expect, test } from "bun:test";
import type { Store } from "../../lib/drafts";
import type { RecapAnswer, RecapRow } from "../../lib/api/types/recap";
import { AWAY_MS, ON_KEY, SEEN_KEY, awayFor, checkRecap, groupRows, hasNews, lastSeen, manyBoards, markLeft, moreCount, needsAction, recapOn, recapSubtitle, returnRow, setRecapOn } from "./recap";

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

const answer = (finished: number, working = 0) => ({ total: finished + working, counts: { needs: 0, working, finished } }) as RecapAnswer;

test("away: a first visit shows nothing; back within an hour shows nothing; after more than an hour it asks since the last seen time once", async () => {
  const s = memStore();
  const t0 = 1_800_000_000_000;
  const asked: string[] = [];
  const ask = async (since: string) => { asked.push(since); return answer(3); };
  expect(await checkRecap(s, t0, ask)).toBeNull();
  expect(lastSeen(s)).toBe(t0);
  expect(await checkRecap(s, t0 + AWAY_MS, ask)).toBeNull();
  const t1 = t0 + AWAY_MS;
  expect(await checkRecap(s, t1 + AWAY_MS + 1, ask)).toEqual({ answer: answer(3), since: t1, awayMs: AWAY_MS + 1 });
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
  expect(await checkRecap(s, back + 60_000, async () => answer(2))).toEqual({ answer: answer(2), since: t0, awayMs: 2 * AWAY_MS + 60_000 });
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
  expect(groupRows(rows).map((g) => [g.label, g.rows.map((r) => r.id)])).toEqual([["Needs you", ["n"]], ["Still working", ["w"]], ["Finished", ["f"]]]);
  expect(groupRows([row({ group: "working" })]).map((g) => g.group)).toEqual(["working"]);
  const att = (kind: "review" | "questions" | "failed") => ({ kind, label: "x", since: "2026-01-01" });
  expect(needsAction(row({ group: "needs", attention: att("review") }))).toBe("Review");
  expect(needsAction(row({ group: "needs", attention: att("questions") }))).toBe("Answer");
  expect(needsAction(row({ group: "needs", attention: att("failed") }))).toBe("Open");
  // A message to send: the same word as on the board and in the Inbox.
  for (const label of ["Send to Mei Ling?", "Send 2 messages?", "A message was not sent"]) {
    expect(needsAction(row({ group: "needs", attention: { ...att("questions"), label } }))).toBe("Check");
  }
  expect(moreCount({ counts: { needs: 1, working: 1, finished: 38 }, tickets: rows })).toBe(37);
  expect(manyBoards(rows)).toBe(true);
  expect(manyBoards([row({}), row({ id: "2" })])).toBe(false);
});

test("tickets that only kept working open no window, and the return is used up", async () => {
  const s = memStore();
  const t0 = 1_800_000_000_000;
  await checkRecap(s, t0, async () => answer(0));
  expect(await checkRecap(s, t0 + 2 * AWAY_MS, async () => answer(0, 4))).toBeNull();
  expect(lastSeen(s)).toBe(t0 + 2 * AWAY_MS);
});

test("while an alert's page is up the window waits, also through closing the app, and covers the whole time away", async () => {
  const s = memStore();
  const t0 = 1_800_000_000_000;
  s.setItem(SEEN_KEY, String(t0));
  const back = t0 + 2 * AWAY_MS;
  let held = true;
  let asks = 0;
  const ask = async () => { asks++; return answer(1); };
  expect(await checkRecap(s, back, ask, () => held)).toBe("held");
  expect(asks).toBe(0);
  // The alert came while the list was loading.
  held = false;
  expect(await checkRecap(s, back, async () => { held = true; return answer(1); }, () => held)).toBe("held");
  markLeft(s, back + 1000);
  expect(lastSeen(s)).toBe(t0);
  held = false;
  expect(await checkRecap(s, back + 2000, ask, () => held)).toEqual({ answer: answer(1), since: t0, awayMs: 2 * AWAY_MS + 2000 });
  // Nothing owed: leaving saves the time.
  markLeft(s, back + 3000);
  expect(lastSeen(s)).toBe(back + 3000);
});

test("the open ticket has news: under Needs you or Finished, on its own board", () => {
  const list = { tickets: [row({ id: "n", group: "needs" }), row({ id: "f" }), row({ id: "w", group: "working" })] };
  const news = (id: string, board = "a") => hasNews(list, { board, id });
  expect([news("n"), news("f"), news("w"), news("other"), news("n", "b"), hasNews(list, null)]).toEqual([true, true, false, false, false, false]);
});

test("an open task whose news stands under its main ticket has news too", () => {
  const list = { tickets: [row({ id: "main", via: { id: "task", title: "Oven" } }), row({ id: "w", group: "working", via: { id: "busy", title: "Shop" } })] };
  const news = (id: string, board = "a") => hasNews(list, { board, id });
  expect([news("main"), news("task"), news("busy"), news("task", "b")]).toEqual([true, true, false, false]);
});

test("back from a ticket: its own row, else the next one that is still there, else the one above", () => {
  const n = (id: string) => row({ id, group: "needs" });
  const f = (id: string) => row({ id });
  const before = [n("a"), n("b"), n("c"), f("d")];
  const id = (opened: RecapRow, now: RecapRow[]) => returnRow(before, opened, now)?.id;
  expect(id(before[1]!, [n("a"), n("b"), f("d")])).toBe("b");
  // Answered: it moved to Still working, so the next question.
  expect(id(before[1]!, [n("a"), n("c"), row({ id: "b", group: "working" }), f("d")])).toBe("c");
  expect(id(before[3]!, [n("a"), n("b")])).toBe("b");
  expect(id(before[0]!, [])).toBeUndefined();
  // The same id on another board is another ticket.
  expect(id(before[0]!, [row({ id: "a", group: "needs", profile: "b" }), n("b")])).toBe("b");
});

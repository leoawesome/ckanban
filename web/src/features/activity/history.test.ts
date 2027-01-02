import { expect, test } from "bun:test";
import type { ActivityRow } from "../../lib/api";
import { HistoryList } from "./history";

function row(key: string, minute: number, fold?: string): ActivityRow {
  return { key, at: new Date(2026, 10, 1, 0, minute).toISOString(), title: key, text: "", who: null, board: null, boardName: null,
    outcome: fold ? "nothing" : "finished", kinds: [fold ? "look" : "finished"], open: { to: "here" }, fold };
}
const lines = (list: HistoryList) => list.blocks.flatMap(b => b.lines);
test("a fold spans pages in the latest position, splitting at local midnight", () => {
  const list = new HistoryList();
  list.merge({ rows: [row("a", 10, "pip"), row("ticket", 6)], before: "cursor", missing: [] });
  list.merge({ rows: [row("b", 0, "pip"), row("c", -1, "pip")], before: null, missing: [] }, true);
  expect(lines(list).map(l => [l.row.key, l.rounds?.length])).toEqual([["a", 2], ["ticket", undefined], ["c", 1]]);
});
test("re-finishing moves the same key out of an older block. A late older answer cannot put it back", () => {
  const list = new HistoryList();
  for (let i = 0; i < 100; i++) list.merge({ rows: Array.from({ length: 30 }, (_, j) => row(String(30*i+j), -(30*i+j))), before: "cursor", missing: [] }, true);
  list.merge({ rows: [row("2050", 15), row("0", 0)], before: "head", missing: [] });
  list.merge({ rows: [row("2050", -2050)], before: null, missing: [] }, true);
  expect(lines(list)).toHaveLength(3000);
  expect(lines(list)[0].row.key).toBe("2050");
  expect(lines(list).every((l, i, all) => !i || l.row.at < all[i-1].row.at)).toBe(true);
});

for (const older of [false, true]) {
  test(older ? "late older page cannot duplicate the newer ticket" : "a second round then the ticket replace the first round", () => {
    const list = new HistoryList();
    const round = (key: string, minute: number, board = "b"): ActivityRow => ({
      ...row(key, minute), kinds: ["look"], outcome: "did", board, open: { to: "ticket", board, id: "id" },
    });
    const sent = ["m1", "m2"].map(key => ({ ...row(key, 1), kinds: ["sent" as const], outcome: "sent" as const, message: {
      id: key, ticketId: "id", board: "b", at: row(key, 1).at, title: "Book", text: "Hello", where: "Chat", to: "Pip",
    } }));
    const first = round("look:1", 2), second = round("look:2", 3);
    list.merge({ rows: [older ? second : first, round("other", 0, "c"), ...sent], before: "cursor", missing: [] });
    list.merge({ rows: [older ? first : second], before: null, missing: [] }, older);
    expect(lines(list).map(l => l.row.key)).toEqual(["look:2", "m2", "m1", "other"]);
    list.merge({ rows: [{ ...round("ticket:b/id", 4), outcome: "finished", kinds: ["finished"] }], before: null, missing: [] });
    expect(lines(list).map(l => l.row.key)).toEqual(["ticket:b/id", "m2", "m1", "other"]);
  });
}

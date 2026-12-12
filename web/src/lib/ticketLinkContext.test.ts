// The shared ticket-id finder: one request for everything drawn together, a memory, chunks of 100 (ticketLinkContext.ts).
import { expect, test } from "bun:test";
import { LOOKUP_CHUNK, MAX_LINKED_IDS, ticketFinder, type TicketHit } from "./ticketLinkContext";

const hit = (title: string): TicketHit => ({ board: "kanban", boardName: "Kanban", title });

function fake(known: Record<string, TicketHit>) {
  const calls: string[][] = [];
  let fail = false;
  const lookup = async (ids: string[]) => {
    calls.push(ids);
    if (fail) throw new Error("down");
    return Object.fromEntries(ids.filter((id) => known[id]).map((id) => [id, known[id]]));
  };
  return { calls, lookup, failNext: (v: boolean) => { fail = v; } };
}

test("calls made together share one request, and found ids are remembered", async () => {
  const f = fake({ t_20261212_aaaa: hit("A"), t_20261212_bbbb: hit("B") });
  const { find, known } = ticketFinder(f.lookup);
  const [a, b] = await Promise.all([find(["t_20261212_aaaa", "t_20261212_zzzz"]), find(["t_20261212_bbbb", "t_20261212_aaaa"])]);
  expect(f.calls).toEqual([["t_20261212_aaaa", "t_20261212_zzzz", "t_20261212_bbbb"]]);
  expect([...a.keys()]).toEqual(["t_20261212_aaaa"]);
  expect(b.get("t_20261212_bbbb")?.title).toBe("B");
  // Asked again: nothing is sent, the memory answers.
  await find(["t_20261212_aaaa", "t_20261212_bbbb", "t_20261212_zzzz"]);
  expect(f.calls.length).toBe(1);
  expect([...known(["t_20261212_bbbb", "t_20261212_zzzz"]).keys()]).toEqual(["t_20261212_bbbb"]);
});

test("a missing id is asked about again only after a while", async () => {
  let t = 0;
  const f = fake({});
  const { find } = ticketFinder(f.lookup, () => t);
  await find(["t_20261212_zzzz"]);
  t = 30_000;
  await find(["t_20261212_zzzz"]);
  expect(f.calls.length).toBe(1);
  t = 61_000;
  await find(["t_20261212_zzzz"]);
  expect(f.calls.length).toBe(2);
});

test("a failed request leaves its ids to ask again at once", async () => {
  const f = fake({ t_20261212_aaaa: hit("A") });
  const { find } = ticketFinder(f.lookup);
  f.failNext(true);
  expect((await find(["t_20261212_aaaa"])).size).toBe(0);
  f.failNext(false);
  expect((await find(["t_20261212_aaaa"])).size).toBe(1);
  expect(f.calls.length).toBe(2);
});

test("more than 100 ids go in requests of at most 100", async () => {
  const f = fake({});
  const { find } = ticketFinder(f.lookup);
  const ids = Array.from({ length: 150 }, (_, i) => `t_20261212_${i.toString(36).padStart(4, "0")}`);
  await find(ids);
  expect(f.calls.map((c) => c.length)).toEqual([LOOKUP_CHUNK, 50]);
});

test("one call looks up at most MAX_LINKED_IDS ids, the first ones", async () => {
  const f = fake({});
  const { find } = ticketFinder(f.lookup);
  const ids = Array.from({ length: 3000 }, (_, i) => `t_20261212_${i.toString(36).padStart(4, "0")}`);
  await find(ids);
  expect(f.calls.flat()).toEqual(ids.slice(0, MAX_LINKED_IDS));
});

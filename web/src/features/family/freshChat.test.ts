import { describe, expect, test } from "bun:test";
import { freshDefault, proposalPatch } from "./freshChat";

const withCache = (cache: any) => ({ session: { cache } as any });

describe("Start work in a fresh chat (no box: the planning chat's size decides)", () => {
  test("fresh over 50k, kept when short or unknown", () => {
    const long = freshDefault(withCache({ tokens: 90_000, coldTokens: 86_200, at: "x", ttl: "1h", model: "m", costUsd: 0 }));
    expect(long).toEqual({ tokens: 86_200, on: true });
    const short = freshDefault(withCache({ tokens: 9_000, at: "x", ttl: "1h", model: "m", costUsd: 0 }));
    expect(short).toEqual({ tokens: 9_000, on: false });
    expect(freshDefault(withCache({ tokens: 50_000 })).on).toBe(false);
    for (const t of [{ session: null }, {}, withCache(null)]) {
      const d = freshDefault(t as any);
      expect(d).toEqual({ tokens: null, on: false });
    }
  });

  test("Start work sends the choice; the text alone sends none", () => {
    const p = { title: "T", description: "D" } as any;
    expect(proposalPatch(p, { fresh: true, saw: "planning" })).toEqual({ title: "T", body: "D", status: "ready", freshChat: true, sawStatus: "planning" });
    expect(proposalPatch(p, { fresh: false, saw: "backlog" })).toEqual({ title: "T", body: "D", status: "ready", freshChat: false, sawStatus: "backlog" });
    expect(proposalPatch(p)).toEqual({ title: "T", body: "D" });
    // A small job starts as one session; writing the text alone never switches it.
    expect(proposalPatch({ ...p, oneSession: true }, { fresh: false, saw: "planning" })).toEqual({ title: "T", body: "D", status: "ready", freshChat: false, sawStatus: "planning", oneSession: true });
    expect(proposalPatch({ ...p, oneSession: true })).toEqual({ title: "T", body: "D" });
  });
});

test("old proposals only send current fields", () => {
  const old = { title: "Important", description: "Keep ⭐", important: true };
  expect(proposalPatch(old)).toEqual({ title: old.title, body: old.description });
});

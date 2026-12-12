import { expect, test } from "bun:test";
import { dismissLimit, isLimitDismissed, limitDismissKey } from "./limitDismiss";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};
const t = (o: Record<string, unknown> = {}) => ({ id: "t_1", outcome: "limit", ...o });

test("the key names the ticket and the limit hit", () => {
  expect(limitDismissKey("b", t({ limit: { at: "2026-12-12T06:49:00Z", resetAt: "2026-12-12T09:00:00Z" } }))).toBe("b/t_1|2026-12-12T06:49:00Z");
  // An older wait without `at`: its reset time; no wait left: the limit's words.
  expect(limitDismissKey("b", t({ limit: { resetAt: "2026-12-12T09:00:00Z" } }))).toBe("b/t_1|2026-12-12T09:00:00Z");
  expect(limitDismissKey("b", t({ limit: null, error: "You've hit your limit" }))).toBe("b/t_1|You've hit your limit");
  expect(limitDismissKey("other", t({ limit: null }))).toBe("other/t_1|limit");
});

test("a dismissed limit stays hidden; a new hit or another ticket shows", () => {
  const s = mem();
  const first = limitDismissKey("b", t({ limit: { at: "A" } }));
  expect(isLimitDismissed(first, s)).toBe(false);
  dismissLimit(first, s);
  expect(isLimitDismissed(first, s)).toBe(true);
  expect(isLimitDismissed(limitDismissKey("b", t({ limit: { at: "B" } })), s)).toBe(false);
  expect(isLimitDismissed(limitDismissKey("b", t({ id: "t_2", limit: { at: "A" } })), s)).toBe(false);
});

test("only the newest 50 are kept, and bad stored data reads as none", () => {
  const s = mem();
  for (let i = 0; i < 60; i++) dismissLimit(`k${i}`, s);
  expect(isLimitDismissed("k59", s)).toBe(true);
  expect(isLimitDismissed("k5", s)).toBe(false);
  s.setItem("ckanban.limitDismissed", "{not json");
  expect(isLimitDismissed("k59", s)).toBe(false);
  dismissLimit("x", s);
  expect(isLimitDismissed("x", s)).toBe(true);
});

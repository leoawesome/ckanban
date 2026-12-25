import { expect, test } from "bun:test";
import { canReopen } from "./family";

const ended = "2026-12-26T03:00:00.000Z";
const mark = { at: "2026-12-26T03:01:00.000Z", by: "user" as const, run: ended, sessionId: "s1" };
const ticket = { status: "review", sessionId: "s1", runEndedAt: ended, running: false, queued: [], session: { openFormId: "f1" }, closedForms: { f1: mark } };

test("a form the user just skipped can come back", () => {
  expect(canReopen(ticket, "f1")).toBe(true);
});

test("not once anything moved on, and never a form somebody else closed", () => {
  const no = (change: object) => expect([change, canReopen({ ...ticket, ...change }, "f1")]).toEqual([change, false]);
  no({ running: true });
  no({ status: "ready" });
  no({ status: "in_progress" });
  no({ queued: [{ id: "m1" }] });
  no({ runEndedAt: "2026-12-26T04:00:00.000Z" });
  no({ sessionId: "s2" });
  no({ session: { openFormId: "f2" } });
  no({ session: null });
  no({ closedForms: {} });
  for (const by of ["task", "main", "ai", undefined]) no({ closedForms: { f1: { ...mark, by } } });
  // An older board's mark says no conversation.
  no({ closedForms: { f1: { ...mark, sessionId: undefined } } });
});

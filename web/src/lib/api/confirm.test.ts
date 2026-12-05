import { expect, test } from "bun:test";
import { askAndResend, NotStarted, type ConfirmAnswer, type ServerConfirm } from "./confirm";

const HUDDLE_409 = { error: "This ticket's huddle has gone quiet but is still open.", confirm: "huddle-open", huddleId: "h_1", huddleState: "quiet", handInWaiting: false };

/** Answers the question with `a`; returns what was asked and what was resent. */
async function run(a: ConfirmAnswer, data: unknown = HUDDLE_409) {
  const asked: ServerConfirm[] = [];
  const sent: object[] = [];
  const out = await askAndResend(data, { status: "ready" }, async (q) => { asked.push(q); return a; }, async (b) => { sent.push(b); return "ok"; });
  return { asked, sent, out };
}

test("Not now sends nothing more and ends quietly with NotStarted", async () => {
  const asked: ServerConfirm[] = [];
  const sent: object[] = [];
  await expect(askAndResend(HUDDLE_409, { status: "ready" }, async (q) => { asked.push(q); return null; }, async (b) => { sent.push(b); }))
    .rejects.toBeInstanceOf(NotStarted);
  expect(sent).toEqual([]);
  expect(asked).toEqual([{ kind: "huddle-open", message: HUDDLE_409.error, huddleId: "h_1", huddleState: "quiet", handInWaiting: false }]);
});

test("Close huddle & start resends with closeHuddle; Start anyway with confirmParallel", async () => {
  expect(await run("close")).toMatchObject({ sent: [{ status: "ready", closeHuddle: true }], out: { value: "ok" } });
  expect((await run("anyway")).sent).toEqual([{ status: "ready", confirmParallel: true }]);
});

test("a 409 that asks nothing is left to the caller; unknown fields are dropped", async () => {
  expect(await run("close", { error: "Conflict" })).toEqual({ asked: [], sent: [], out: null });
  expect((await run("anyway", { ...HUDDLE_409, huddleState: "working", huddleWhy: "finding" })).asked[0]).toMatchObject({ huddleState: "working", huddleWhy: "finding" });
  expect((await run("anyway", { confirm: "run-active", huddleState: "odd", huddleWhy: "odd" })).asked).toEqual([{ kind: "run-active", message: "" }]);
});

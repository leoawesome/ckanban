// A stuck main ticket's card says "stuck" once, and why.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");

const at = new Date(Date.now() - 3_600_000).toISOString();
const reason = "Pay by card waits for a ticket that is gone";
const attention = { kind: "blocked", label: "Plan stuck", since: at };
const family = { tools: 2, open: 1, toolsDone: 1, tasks: 2, tasksDone: 1, running: [], working: [], costUsd: 0, line: { text: `Stuck: ${reason}`, tone: "warn" }, waiting: null, needsYou: [] };
const main = (more: object = {}) => ({ id: "t_1", title: "New website", status: "review", main: true, running: false, outcome: "done", createdAt: at, updatedAt: at, tags: [], needs: [],
  plan: { state: "stuck", reason }, desk: { who: "pip", state: "needs" }, attention, familyCard: family,
  session: { lastMessage: { role: "assistant", text: "I split this.", at }, openQuestions: 0 }, ...more }) as unknown as Ticket;

function draw(ticket: Ticket) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  flushSync(() => root.render(<Card ticket={ticket} />));
  const got = { stuck: host.textContent!.match(/stuck/gi)?.length ?? 0, line: host.querySelector(".card-note, .card-activity, .card-last")?.textContent ?? null, chip: host.querySelector(".badge.plan")?.textContent ?? null, why: host.querySelector<HTMLElement>(".badge.plan")?.title };
  root.unmount();
  host.remove();
  return got;
}

const later = new Date(Date.now() + 86_400_000).toISOString();
for (const [name, more] of [
  ["in Need me", {}],
  ["snoozed", { attention: null, snoozed: { until: later, attention } }],
  ["snoozed, kept in progress by the server", { status: "in_progress", attention: null, snoozed: { until: later, attention } }],
  ["on Tracking only", { attention: null, tracking: { on: true, since: at } }],
] as const) test(`${name}: "stuck" once, with the reason, and no chip`, () => {
  const got = draw(main(more));
  expect(got.line).toBe(`Stuck: ${reason}`);
  expect([got.stuck, got.chip]).toEqual([1, null]);
});

test("no reason: the line stays, still no chip", () => {
  const got = draw(main({ plan: { state: "stuck" }, familyCard: { ...family, line: null } }));
  expect([got.line, got.stuck, got.chip]).toEqual(["Plan stuck", 1, null]);
});

test("the chip stays where it is the only sign: paused, a question first, the short Done row", () => {
  expect(draw(main({ plan: { state: "paused" }, attention: null, familyCard: { ...family, line: null } })).chip).toBe("Plan paused");
  const asks = draw(main({ attention: { kind: "questions", label: "Answer 1 question", since: at }, familyCard: { ...family, line: null } }));
  expect([asks.stuck, asks.chip]).toEqual([1, "Plan stuck"]);
  const done = draw(main({ status: "done", attention: null }));
  expect([done.stuck, done.chip, done.why]).toEqual([1, "Plan stuck", `Stuck: ${reason}`]);
});

const waits = "there are questions for you";
const asking = (more: object = {}) => main({ plan: { state: "stuck", reason: waits }, familyCard: { ...family, line: { text: `Stuck: ${waits}`, tone: "warn" } }, desk: { who: "pip", state: "need", since: at }, ...more });
const form = { lastMessage: { role: "assistant", text: "Two things.", at }, openQuestions: 1, openForm: [{ question: "Which colour?" }] };
const ask = (label: string) => ({ kind: "questions", label, since: at });

test("stopped by a question: the card shows the question, never \"stuck\"", () => {
  const drawn = (more: object) => { const got = draw(asking(more)); return [got.line, got.stuck, got.chip]; };
  expect(drawn({ attention: ask("Answer 1 question"), session: form })).toEqual(["Which colour?", 0, null]);
  expect(drawn({ attention: ask("Add keys") })).toEqual(["Add keys", 0, null]);
  const words = { lastMessage: { role: "assistant", text: "**Left or right?**", at }, openQuestions: 0 };
  expect(drawn({ attention: ask("Needs your answer"), session: words })[0]).toContain("Left or right?");
  expect(drawn({ attention: ask("Needs your answer"), session: words }).slice(1)).toEqual([0, null]);
  // Snoozed in the Tracking row: like any other snoozed question.
  expect(drawn({ attention: null, snoozed: { until: later, attention: ask("Answer 1 question") }, session: form }).slice(1)).toEqual([0, null]);
});

test("a question on a plan stopped by something else keeps the chip, and so does nothing to answer", () => {
  expect(draw(main({ attention: ask("Answer 1 question"), familyCard: { ...family, line: null } })).chip).toBe("Plan stuck");
  expect(draw(asking()).line).toBe(`Stuck: ${waits}`);
});

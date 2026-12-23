// A feature's card while its tasks work and its own AI doesn't: since 18 Dec the server keeps it "in_progress" until the plan is over.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import type { Ticket } from "../../lib/api";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
afterAll(() => GlobalRegistrator.unregister());
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const { Card } = await import("./Card");

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const family = { tools: 6, open: 4, toolsDone: 2, tasks: 6, tasksDone: 2, running: ["Pay by card", "Pick a pickup time"], working: ["Pay by card", "Pick a pickup time"],
  costUsd: 0, line: { text: "Pay by card", tone: "work" }, waiting: null, needsYou: [] };
const feature = (more: object = {}) => ({ id: "t_1", title: "Online shop", status: "in_progress", main: true, running: false, outcome: "done", createdAt: ago(300), updatedAt: ago(6), tags: [], needs: [],
  lastActivity: "Finished", lastActivityAt: ago(6), runStartedAt: ago(9), runEndedAt: ago(6), plan: { state: "running" }, tryIt: { at: ago(6), text: "Open the shop page" }, desk: { who: "pip", state: "idle" }, attention: null,
  session: { lastMessage: { role: "assistant", text: "Two tasks are at work.", at: ago(6) }, openQuestions: 0 }, familyCard: family, ...more }) as unknown as Ticket;

/** What the card says when drawn after `before` (the same ticket a moment earlier). */
function draw(...tickets: Ticket[]) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  for (const ticket of tickets) flushSync(() => root.render(<Card ticket={ticket} />));
  const got = { line: host.querySelector(".card-activity, .card-last, .card-note, .card-try")?.textContent ?? null, foot: host.querySelector(".card-foot")?.textContent ?? "",
    all: host.textContent ?? "", amber: !!host.querySelector(".quiet, .is-quiet, .warn"), runs: !!host.querySelector(".card.is-running"), lines: host.querySelectorAll(".card-activity, .card-last, .card-note, .card-try").length };
  root.unmount();
  host.remove();
  return got;
}

test("tasks at work: the card names the task and counts them, without its own Finished, age or Try this", () => {
  const own = feature({ running: true, desk: { who: "pip", state: "working" }, lastActivity: "Reading the plan", lastActivityAt: ago(0) });
  for (const got of [draw(feature()), draw(own, feature())]) {
    expect(got.line).toBe("Pay by card");
    expect(got.foot).toContain("2 of 6 tasks");
    expect(got.all).not.toMatch(/Finished|quiet for|Try this/);
    expect([got.amber, got.runs, got.lines]).toEqual([false, true, 1]);
  }
});

test("a quiet task is said in amber, in the server's words", () => {
  const got = draw(feature({ familyCard: { ...family, line: { text: "Stuck: Pay by card has had no output for 12 min", tone: "warn" } } }));
  expect(got.line).toBe("Stuck: Pay by card has had no output for 12 min");
  expect(got.amber).toBe(true);
});

test("no task works right now: no age, no Finished and no running look", () => {
  const got = draw(feature({ familyCard: { ...family, running: [], working: [], line: null } }));
  expect(got.all).not.toMatch(/Finished|quiet for|Try this|Running/);
  expect(got.line).toContain("Two tasks are at work.");
  expect(got.foot).toContain("2 of 6 tasks");
  expect([got.amber, got.runs]).toEqual([false, false]);
});

test("the feature's own AI at work: its own step and age, as before", () => {
  const got = draw(feature({ running: true, desk: { who: "pip", state: "working" }, lastActivity: "Reading the plan" }));
  expect(got.line).toBe("Reading the plan · quiet for 6m");
  expect(got.amber).toBe(true);
});

test("an ordinary ticket at work keeps its step and age", () => {
  const got = draw(feature({ main: false, familyCard: null, running: true, desk: { who: "pip", state: "working" }, lastActivity: "Reading the plan" }));
  expect(got.line).toBe("Reading the plan · quiet for 6m");
});

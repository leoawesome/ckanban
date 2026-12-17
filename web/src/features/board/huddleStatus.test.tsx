import { expect, test } from "bun:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import type { Ticket } from "../../lib/api";
import { cardFamily } from "./cardState";
import { phoneStatus } from "../ticket/phoneStatus";
import { cardOwnWorking, outcomeBadge } from "./Card";

const host = {
  id: "host", title: "Saved room", status: "in_progress", running: false,
  autoHuddle: { state: "live", huddleId: "room" }, runStartedAt: null,
  lastActivity: "Auto huddle: waiting for the review", tags: [], needs: [],
} as unknown as Ticket;
const desktop = (ticket: Ticket) => render(outcomeBadge(ticket, false));

test("the idle host card waits without showing run activity", () => {
  expect(cardOwnWorking(host)).toBe(false);
  expect(render(outcomeBadge(host))).toContain("Waiting for huddle");
});

test("desktop header waits for an open room", () => {
  expect(desktop(host)).toContain("Waiting for huddle");
});

test("phone header waits without spinning", () => {
  expect(phoneStatus(host, null, null)).toEqual({ label: "Waiting for huddle", tone: "warn" });
});

test("a host wake, an ordinary run and a stale waiting flag keep Running", () => {
  for (const ticket of [
    { ...host, running: true },
    { ...host, autoHuddle: null },
    { ...host, autoHuddle: { state: "waiting" } },
  ]) {
    expect(cardOwnWorking(ticket)).toBe(true);
    expect(desktop(ticket)).toContain("Running");
    expect(phoneStatus(ticket, null, null)).toEqual({ label: "Running", tone: "info", busy: true, own: true });
  }
});

test("a live flag outside In Progress is ignored", () => {
  const done = { ...host, status: "done" as const };
  expect(desktop(done)).toBe("");
  expect(phoneStatus(done, null, null).label).toBe("Done");
});

test("other waits, family work and questions take priority", () => {
  const queued = { ...host, slotWait: { at: "now", from: { status: "planning" as const, outcome: null } } };
  expect(desktop(queued)).toContain("Queued");
  expect(phoneStatus(queued, null, null).label).toBe("Queued");
  const family = { ...host, main: true, familyWorking: 1, familyCard: { tools: 1, running: ["task"] } };
  expect(cardFamily(family, cardOwnWorking(host)).busy).toBe(true);
  expect(phoneStatus({ ...family, status: "review" }, null, null).label).toBe("Working on tasks");
  expect(phoneStatus(family, null, { kind: "questions", label: "Answer" }).label).toBe("Answer");
});

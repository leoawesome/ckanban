import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Handoff, SessionEntry, Ticket } from "../../lib/api";
import { CarriedOn } from "./DeskEvents";

const at = "2026-12-17T12:00:00.000Z";
const next = "2026-12-17T12:00:01.000Z";
function draw(event: Partial<Handoff>, been: object[] = []) {
  const ticket = {
    desk: { who: "paper", been, undo: { at: next } },
    runPlan: { at, items: [{ state: "doing" }] },
  } as unknown as Ticket;
  const entry = { handoff: { at, from: "codex", to: "claude", earlier: 0, reason: "choice", ...event } } as SessionEntry;
  return renderToStaticMarkup(<CarriedOn slug="demo" ticket={ticket} entry={entry} old={false} onError={() => {}} />);
}

test("reopened paused handoff keeps the recipient without implying a restart", () => {
  const html = draw({ toTeammate: "ink" });
  expect(html).toContain("Handed to @ink");
  expect(html).toContain("Earlier chat with @codex");
  expect(html).not.toMatch(/step|carries on|Undo/);
});

test("rapid switches on the same AI use each event's names, with Undo on the latest", () => {
  const been = ["codex", "ink", "paper"].map((who, i) => ({ who, kind: "desk", from: [at, at, next][i] }));
  expect(draw({ toTeammate: "ink" }, been)).toContain("Handed to @ink");
  const html = draw({ at: next, from: "claude", fromTeammate: "ink", toTeammate: "paper", reason: "limit" }, been);
  expect(html).toContain("@ink ran out of credit");
  expect(html).toContain("Earlier chat with @ink");
  expect(html).toContain("Handed to @paper");
  expect(html).toContain(">Undo<");
});

test("old handoffs and default AI seats fall back independently", () => {
  expect(draw({})).toContain("Handed to @claude");
  expect(draw({})).toContain("Earlier chat with @codex");
  expect(draw({ fromTeammate: "pen" })).toContain("Earlier chat with @pen");
});

import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Handoff, SessionEntry, Ticket } from "../../lib/api";
import { BotNames, botNames } from "../../hooks/botNames";

// The earlier chat can open files, so it pulls in the PDF viewer, whose worker is a Vite `?url` import Bun can't load.
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { CarriedOn, UndoneTurn } = await import("./DeskEvents");

const mira = "a".repeat(32);
const pip = "b".repeat(32);
const names = botNames({
  teammates: [{ name: mira, botId: mira, handle: "mira" }, ...["ink", "paper", "pen"].map(name => ({ name }))],
  legacyOwners: [{ name: pip, label: "pip", hidden: true }],
} as Parameters<typeof botNames>[0]);

const at = "2026-12-17T12:00:00.000Z";
const next = "2026-12-17T12:00:01.000Z";
function draw(event: Partial<Handoff>, been: object[] = []) {
  const ticket = {
    desk: { who: "paper", been, undo: { at: next } },
    runPlan: { at, items: [{ state: "doing" }] },
  } as unknown as Ticket;
  const entry = { handoff: { at, from: "codex", to: "claude", earlier: 0, reason: "choice", ...event } } as SessionEntry;
  return renderToStaticMarkup(<BotNames.Provider value={names}><CarriedOn slug="demo" ticket={ticket} entry={entry} old={false} onError={() => {}} /></BotNames.Provider>);
}

test("reopened paused handoff keeps the recipient without implying a restart", () => {
  const html = draw({ toTeammate: "ink" });
  expect(html).toContain("Handed to @ink");
  expect(html).toContain(">Earlier chat<");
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

test("a removed AI's ticket says who carries on, without an Undo of its own", () => {
  const html = draw({ at: next, toTeammate: "ink", reason: "removed" }, ["codex", "ink"].map((who, i) => ({ who, kind: "desk", from: [at, next][i] })));
  expect(html).toContain("Codex was removed. @ink carries on here");
  expect(html).not.toContain(">Undo<");
});

test("old handoffs and default AI seats fall back independently", () => {
  expect(draw({})).toContain("Ticket handed over");
  expect(draw({})).toContain(">Earlier chat<");
  expect(draw({ fromTeammate: "pen" })).toContain("Earlier chat with @pen");
});

test("saved handoffs resolve each permanent identity even when the agent changed", () => {
  const same = draw({ fromTeammate: mira, toTeammate: mira, reason: "limit" });
  expect(same).toContain("@mira ran out of credit");
  expect(same).toContain("Handed to @mira");
  expect(draw({ fromTeammate: pip, toTeammate: mira })).toContain("Earlier chat with @pip");
  expect(draw({ fromTeammate: "c".repeat(32), toTeammate: "missing" })).not.toContain("@");
});

test("Undo ignores old generated text and never guesses a teammate from the provider", () => {
  for (const who of [mira, "c".repeat(32), "codex"]) {
    const entry = { text: `@${who}'s turn was undone.`, undone: { who, provider: "codex", earlier: 0 } } as SessionEntry;
    const html = renderToStaticMarkup(<BotNames.Provider value={names}><UndoneTurn slug="demo" ticketId="t" entry={entry} old /></BotNames.Provider>);
    expect(html).toContain(who === mira ? "@mira" : "The turn was undone");
    expect(html).not.toContain(who);
  }
});

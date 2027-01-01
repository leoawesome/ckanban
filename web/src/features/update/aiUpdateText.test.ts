import { expect, test } from "bun:test";
import type { AiTool, AiToolUpdate } from "../../lib/api/types/aiTools";
import { aiUpdateView, busyText, keysOf, newModelsText, versionLine } from "./aiUpdateText";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const tool = (id: AiTool["id"], more: Partial<AiTool> = {}): AiTool => ({
  id, name: id[0].toUpperCase() + id.slice(1), installed: true, version: "2.0.15", latest: "2.0.25", updateAvailable: true, checkedAt: null, managedBy: "own", app: null, update: null, ...more,
});
const update = (state: AiToolUpdate["state"], more: Partial<AiToolUpdate> = {}): AiToolUpdate => ({
  state, from: "2.0.15", to: "2.0.25", waiting: 0, error: null, newModels: [], startedAt: "2026-12-22T11:00:00Z", finishedAt: state === "done" || state === "failed" ? "2026-12-22T11:01:00Z" : null, ...more,
});
const view = (tools: AiTool[], hidden: string[] = []) => aiUpdateView(tools, new Set(hidden), NOW);

test("several new versions share one line, and hiding lasts until the next version", () => {
  const tools = [tool("grok"), tool("gemini", { latest: "1.7.0" }), tool("claude", { updateAvailable: false })];
  const v = view(tools)!;
  expect(v.kind === "new" && v.tools.map((t) => t.id)).toEqual(["grok", "gemini"]);
  const hidden = keysOf(v);
  expect(view(tools, hidden)).toBeNull();
  const next = view([tool("grok", { latest: "2.0.26" }), tools[1]], hidden)!;
  expect(next.kind === "new" && next.tools.map((t) => t.id)).toEqual(["grok"]);
});

test("one line at a time: under way, failed, done, then what is out", () => {
  const done = tool("claude", { updateAvailable: false, update: update("done", { newModels: ["Saga 6"] }) });
  const failed = tool("grok", { update: update("failed", { error: "The disk is full." }) });
  expect(view([done, failed, tool("gemini", { update: update("updating") })])!.kind).toBe("busy");
  const f = view([done, failed])!;
  expect(f.kind).toBe("failed");
  // Hiding a failure hides that version's line too; a new try that fails shows again.
  expect(view([failed], keysOf(f))).toBeNull();
  expect(view([tool("grok", { update: update("failed", { finishedAt: "2026-12-22T11:30:00Z" }) })], keysOf(f))!.kind).toBe("failed");
  expect(view([done])!.kind).toBe("done");
  expect(aiUpdateView([done], new Set(), NOW + 25 * 3600_000)).toBeNull();
  expect(newModelsText([done])).toBe("New model: Saga 6.");
});

test("the busy line says tickets keep running, and what a waiting update waits for", () => {
  expect(busyText([tool("grok", { update: update("updating") })])).toBe("Updating Grok… Your tickets keep running.");
  expect(busyText([tool("codex", { update: update("waiting", { waiting: 2 }) })])).toBe("Codex's update waits for 2 running jobs that use Codex to finish.");
});

test("a card never says up to date when the newest version isn't known", () => {
  expect(versionLine(tool("grok"))).toEqual({ text: "Version 2.0.15, 2.0.25 is ready", action: "update" });
  expect(versionLine(tool("grok", { latest: "2.0.15", updateAvailable: false }))).toEqual({ text: "Version 2.0.15, up to date", action: null });
  expect(versionLine(tool("gemini", { latest: null, updateAvailable: false }))).toEqual({ text: "Version 2.0.15", action: null });
  expect(versionLine(tool("codex", { app: "ChatGPT", latest: null, updateAvailable: false }))).toEqual({ text: "Version 2.0.15, updates with the ChatGPT app", action: "open" });
  expect(versionLine(tool("grok", { update: update("failed", { error: "The disk is full." }) }))).toEqual({ text: "Version 2.0.15, 2.0.25 is ready", action: "retry", error: "The disk is full." });
  expect(versionLine(tool("grok", { installed: false }))).toBeNull();
});

// The default effort on a ticket's menu line, in the Tasks tab and in "Who does tasks" is the one Claude Code uses for
// that model (GET /api/claude/defaults), never the user's `effortLevel` for a model that ignores it.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";
import type { Profile, Ticket } from "../../lib/api";
import type { BoardForm } from "../settings/useBoardForm";

GlobalRegistrator.register({ url: "http://localhost:4000/" });
Object.assign(globalThis, { EventSource: class { close() {} addEventListener() {} }, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => GlobalRegistrator.unregister());
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
mock.module("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.js" }));
const { RunSheet, useTicketSettings } = await import("./RunSettings");
const { FamilyTab } = await import("../family/FamilyTab");
const { TasksGroup } = await import("../settings/TasksGroup");
const { setProviders } = await import("../../hooks/useProviders");
const model = (id: string, label: string, resolved: string) => ({ id, label, resolved, efforts: ["low", "medium", "high", "xhigh", "max"], default: false });
const providers = [{ id: "claude", installed: true, signedIn: true, models: [
  model("opus", "Opus 5.6", "claude-opus-5-6"), model("claude-opus-4-8", "Opus 4.8", "claude-opus-4-8"), model("saga", "Saga 6", "claude-saga-6"),
] }] as any;
setProviders(providers);
// The user's settings file says xhigh: Opus 4.8 honours it, Opus 5.6 doesn't, and Saga is unknown.
const claude = { model: null, effort: "medium", efforts: { opus: "medium", "claude-opus-5-6": "medium", "claude-opus-4-8": "xhigh" } };
const mate = { name: "claude", aiOf: "claude", runsOn: { ai: "claude", model: null, effort: null }, canWork: true };
const asked: string[] = [];

globalThis.fetch = (async (url: string) => {
  if (url.startsWith("/api/claude/defaults")) { asked.push(url); return Response.json(claude); }
  if (url.endsWith("/teammates")) return Response.json({ teammates: [mate] });
  if (url.includes("/family")) return Response.json([]);
  return Response.json({}, { status: 503 });
}) as unknown as typeof fetch;

const profile = { slug: "plain", provider: "claude" } as Profile;
const ticket = (more: object = {}) => ({ id: "t", title: "Main", teammate: "claude", status: "planning", conversationProvider: "claude", updatedAt: "x", ...more }) as unknown as Ticket;
async function show(node: import("react").ReactElement) {
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  await act(async () => root.render(node));
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  return { box, end: () => act(() => root.unmount()) };
}

test("the ticket menu names the effort Claude Code uses for the ticket's model", async () => {
  const text = async (t: Ticket) => {
    let text = "";
    function Probe() { text = useTicketSettings(profile, t).effective.text; return null; }
    (await show(h(Probe))).end();
    return text;
  };
  expect(await text(ticket())).toBe("Opus 5.6 · medium");
  expect(await text(ticket({ model: "claude-opus-4-8" }))).toBe("Opus 4.8 · xhigh");
  expect(await text(ticket({ model: "saga" }))).toBe("Saga 6 · default effort");
  expect(await text(ticket({ effort: "high" }))).toBe("Opus 5.6 · high");
  // The board's own folder can hold Claude settings, so the board is named.
  expect(asked[0]).toBe("/api/claude/defaults?profile=plain");
});

test("Switch teammate shows the default effort of the model picked there", async () => {
  const sheet = async (t: Ticket) => {
    function Sheet() { return h(RunSheet, { profile, ticket: t, settings: useTicketSettings(profile, t), locked: false, pausing: false, onClose: () => {} }); }
    const s = await show(h(Sheet));
    const text = document.querySelector('[aria-label^="Effort for this ticket"]')!.textContent;
    s.end();
    return text;
  };
  expect(await sheet(ticket())).toContain("medium");
  expect(await sheet(ticket({ model: "claude-opus-4-8" }))).toContain("xhigh");
});

test("the pickers name the default model and effort by value", async () => {
  function Sheet() { return h(RunSheet, { profile, ticket: ticket(), settings: useTicketSettings(profile, ticket()), locked: false, pausing: false, onClose: () => {} }); }
  const s = await show(h(Sheet));
  const rows = async (label: string) => {
    const trigger = document.querySelector<HTMLButtonElement>(`[aria-label^="${label} for this ticket"]`)!;
    await act(async () => trigger.click());
    const text = document.querySelector(".ticket-options")!.textContent;
    await act(async () => trigger.click());
    return text;
  };
  expect(await rows("Model")).toContain("Default (Opus 5.6)");
  expect(await rows("Effort")).toContain("Default (medium)");
  expect(document.body.textContent).not.toMatch(/teammate default/i);
  s.end();
});

test("the Tasks tab names it for each task's model", async () => {
  const main = ticket({ status: "in_progress" });
  const task = (id: string, more: object = {}) => ticket({ id, title: id, partOf: "t", status: "in_progress", createdAt: id, ...more });
  const s = await show(h(FamilyTab, { slug: "plain", profile, ticket: main, tickets: [main, task("a"), task("b", { model: "opus" }), task("c", { model: "claude-opus-4-8" })],
    planTasks: [], onError: () => {}, onAddMore: () => {}, onOpenTicket: () => {} } as any));
  const text = s.box.textContent!;
  s.end();
  expect(text).not.toContain("Default model");
  expect(text).toContain("Opus 5.6 · medium");
  expect(text).toContain("Opus 4.8 · xhigh");
});

test("Who does tasks: Higher and Lower step from it", async () => {
  const f = { model: "", effort: "", aiDefaults: {}, claude, tasks: { build: { model: "", effort: "", effortStep: 1 }, test: { model: "", effort: "", effortStep: -1 } } } as unknown as BoardForm;
  const team = { list: { default: "claude", teammates: [mate] }, failed: false, load: async () => {} } as any;
  const s = await show(h(TasksGroup, { f, team, list: providers, inUse: [] }));
  const row = (name: string) => s.box.querySelector(`[aria-label^="${name}:"]`)!.getAttribute("aria-label");
  const [research, build, tests] = [row("Research"), row("Build"), row("Test")];
  s.end();
  expect(research).toContain("Opus 5.6 · medium");
  expect(build).toContain("Opus 5.6 · high (higher)");
  expect(tests).toContain("Opus 5.6 · low (lower)");
});

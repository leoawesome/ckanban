// Outside-in contract: handing a ticket to another AI (contracts/api.md "Hand-off to another AI", `GET`/`POST
// .../handoff`, `GET .../conversation` with a hand-off entry and `?earlier=<n>`). A Claude ticket paused at its usage
// limit goes on with Codex (the fake `codex app-server`) in a new chat whose first prompt carries the summary; the old
// chat stays readable; the refusals (same AI, unknown AI, no chat, from a run, not signed in, at its limit). A PATCH of
// `provider` hands off too (and stays idle even at a limit); Gemini hands off to Grok.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { parseTicketFile, readJsonl } from "./files";
import { Scripts, scriptDir } from "./runs";
import { schemaProblems } from "./schema";

let d: Daemon;
const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-handoff-"))));
const SLUG = "handoff";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Handoff", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;
const codexLog = () => (existsSync(d.env.FAKE_CODEX_LOG) ? readJsonl(d.env.FAKE_CODEX_LOG) : []) as any[];
const ticket = async (id: string) => (await d.api("GET", T(id))).data;

test("a Claude ticket at its limit goes on with Codex in a new chat; the old chat stays", async () => {
  const tag = s.set("limit-then-codex", [{ mode: "limit" }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Speed up the card list", body: `Keep the list fast with 10,000 tickets. ${tag}`, mode: "auto", status: "ready" })).data;
  const paused = await until(async () => {
    const x = await ticket(t.id);
    return x.outcome === "limit" && !x.running ? x : null;
  }, 30_000, "the limit pause");
  expect(paused.conversationProvider).toBe("claude");
  const oldSession = paused.sessionId;

  // The buttons: Codex first, each AI set up or not and at its limit or not; Claude is out of usage now.
  const opts = await d.api("GET", `${T(t.id)}/handoff`);
  expect(opts.status).toBe(200);
  expect(opts.data).toMatchObject({ provider: "claude", chat: "claude", running: false, paused: true, uses: { chrome: null, connections: false } });
  expect(opts.data.ais.map((a: any) => a.id)).toEqual(["codex", "claude", "gemini", "grok"]);
  expect(opts.data.ais[0]).toMatchObject({ id: "codex", name: "Codex", ready: true, why: null, atLimit: false, resetAt: null, current: false });
  expect(opts.data.ais[1]).toMatchObject({ id: "claude", current: true, atLimit: true });
  expect(typeof opts.data.ais[1].resetAt).toBe("string");

  // Refusals: the same AI, an unknown one, no provider, from a run.
  expect((await d.api("POST", `${T(t.id)}/handoff`, { provider: "claude" })).status).toBe(400);
  expect((await d.api("POST", `${T(t.id)}/handoff`, { provider: "nope" })).status).toBe(400);
  expect((await d.api("POST", `${T(t.id)}/handoff`, {})).status).toBe(400);
  expect((await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);

  const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" });
  expect(r.status).toBe(202);
  expect(r.data.handoff).toMatchObject({ from: "claude", to: "codex", reason: "limit", summaryFile: "handoff-0.md", earlier: 0 });
  const summary: string = r.data.handoff.summary;
  expect(summary).toStartWith("# Hand-off from Claude");
  expect(summary).toContain("Speed up the card list");
  expect(summary).toContain("Claude reached its usage limit");
  // The board's own notes (the limit pause, a hand-off) are never the "Last result".
  expect(summary).not.toContain("Usage limit hit");
  expect(summary.split(/\s+/).length).toBeLessThanOrEqual(2000);
  expect(readFileSync(join(d.home, "profiles", SLUG, "tickets", t.id, "handoff-0.md"), "utf8")).toBe(summary);

  // The new AI starts at once, in a new chat whose first prompt ends with the summary.
  await until(() => codexLog().some((l) => l.method === "turn/start" && l.params.input[0].text.includes("# Hand-off from Claude")) || null, 30_000, "Codex's first turn");
  const turn = codexLog().find((l) => l.method === "turn/start" && l.params.input[0].text.includes("# Hand-off from Claude"))!;
  expect(turn.params.input[0].text).toContain("You take over from Claude");
  expect(turn.params.input[0].text).not.toContain("chose not to continue the earlier conversation");
  expect(codexLog().some((l) => l.method === "thread/resume")).toBe(false);
  const after = await until(async () => {
    const x = await ticket(t.id);
    return x.sessionStarted === true && !x.running ? x : null;
  }, 30_000, "the Codex run to end");
  expect(after).toMatchObject({ provider: "codex", conversationProvider: "codex" });
  expect(after.outcome).not.toBe("limit");
  expect(after.limit ?? null).toBeNull();
  const m = meta(t.id);
  expect(m.handoffPending ?? null).toBeNull();
  expect(m.sessionId).not.toBe(oldSession);
  expect(m.earlierSessions).toHaveLength(1);
  expect(m.earlierSessions[0]).toMatchObject({ sessionId: oldSession, provider: "claude", handoff: { from: "claude", to: "codex", reason: "limit", summaryFile: "handoff-0.md" } });
  expect(schemaProblems("ticket.schema.json", { ...m, body: "x" }, t.id)).toEqual([]);

  // The chat: one hand-off entry stands for Claude's chat (with the summary sent); `?earlier=0` opens that chat.
  const conv = await d.api("GET", `${T(t.id)}/conversation`);
  expect(conv.status).toBe(200);
  const h = conv.data.entries.find((e: any) => e.handoff);
  expect(h).toMatchObject({ uuid: `handoff-${oldSession}`, kind: "board", handoff: { from: "claude", to: "codex", earlier: 0, summary } });
  expect(typeof h.handoff.messages).toBe("number");
  expect(conv.data.entries.some((e: any) => e.role === "user" && String(e.text ?? "").includes("[fake:limit-then-codex]"))).toBe(false);
  const old = await d.api("GET", `${T(t.id)}/conversation?earlier=0`);
  expect(old.status).toBe(200);
  expect(old.data.total).toBe(h.handoff.messages);
  expect((await d.api("GET", `${T(t.id)}/conversation?earlier=5`)).status).toBe(404);

  // Back to Claude by PATCH: a second hand-off, without starting a run (the ticket isn't paused).
  const back = await d.api("PATCH", T(t.id), { provider: "claude" });
  expect(back.status).toBe(200);
  const m2 = meta(t.id);
  expect(m2).toMatchObject({ provider: "claude", conversationProvider: "claude", handoffPending: true, sessionStarted: false });
  expect(m2.earlierSessions).toHaveLength(2);
  expect(m2.earlierSessions[1]).toMatchObject({ provider: "codex", handoff: { from: "codex", to: "claude", reason: "choice", summaryFile: "handoff-1.md" } });
  expect(readFileSync(join(d.home, "profiles", SLUG, "tickets", t.id, "handoff-1.md"), "utf8")).not.toContain("Handed off from");
}, 90_000);

test("an answer the limit cut off goes to the next AI in the summary", async () => {
  const tag = s.set("answer-cut-off", [{ summary: "Which price should the page show?", status: "questions" }, { mode: "limit" }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Update the price page", body: `Show the new kitchen prices on the page. ${tag}`, mode: "auto", status: "ready" })).data;
  await until(async () => {
    const x = await ticket(t.id);
    return x.outcome === "needs_input" && !x.running && x.runStartedAt == null ? x : null;
  }, 30_000, "the question");
  const text = "My answers:\n- Which price should the page show? → From RM9,000\n- Tell the customers too? → No, only the page";
  expect((await d.api("POST", `${T(t.id)}/chat`, { text, typed: false }, { "x-ckanban-source": "ui" })).status).toBe(202);
  await until(async () => {
    const x = await ticket(t.id);
    return x.limit && !x.running ? x : null;
  }, 30_000, "the limit");
  const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" });
  expect(r.status).toBe(202);
  const summary: string = r.data.handoff.summary;
  expect(summary).toContain("## The user's last message, not answered yet\n> My answers:\n> - Which price should the page show? → From RM9,000\n> - Tell the customers too? → No, only the page\n");
  expect(summary.indexOf("## The user's last message")).toBeLessThan(summary.indexOf("## Goal"));
}, 90_000);

test("a ticket with no chat yet has nothing to hand off", async () => {
  const t = (await d.api("POST", `${P}/tickets`, { title: "Not started", body: "x" })).data;
  const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" });
  expect(r.status).toBe(400);
  expect(r.data.error).toBe("This ticket has no chat yet: pick Codex in its settings instead.");
  const o = await d.api("GET", `${T(t.id)}/handoff`);
  expect(o.data).toMatchObject({ provider: "claude", chat: null, paused: false });
  // Without a chat a PATCH simply sets the AI.
  expect((await d.api("PATCH", T(t.id), { provider: "codex" })).status).toBe(200);
  expect(meta(t.id).earlierSessions ?? []).toEqual([]);
});

const agyLog = (file: string) => (existsSync(file) ? readJsonl(file) : []) as any[];
const promptOf = (l: any) => (l.params?.prompt ?? []).map((c: any) => c.text ?? "").join("");
/** A Claude ticket with a finished chat. */
const claudeChat = async (title: string) => {
  const t = (await d.api("POST", `${P}/tickets`, { title, body: "x" })).data;
  // The board looks for a related ticket in the background and writes its answer late: "Not related" ends that first.
  expect((await d.api("PATCH", T(t.id), { parentSuggestion: null })).status).toBe(200);
  expect((await d.api("POST", `${T(t.id)}/chat`, { text: "hello" })).status).toBe(202);
  return until(async () => {
    const x = await ticket(t.id);
    // runStartedAt is cleared by the run's last write, a moment after `running` turns false: the ticket's version
    // (`updatedAt`) read before it is already old.
    return x.sessionStarted === true && !x.running && x.runStartedAt == null ? x : null;
  }, 30_000, "the chat run to end");
};

test("a PATCH of the AI on a ticket paused at its limit waits for Resume before starting the new AI with the summary", async () => {
  const tag = s.set("limit-then-patch", [{ mode: "limit" }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Tidy the settings", body: `Group the settings. ${tag}`, mode: "auto", status: "ready" })).data;
  const paused = await until(async () => {
    const x = await ticket(t.id);
    return x.outcome === "limit" && !x.running ? x : null;
  }, 30_000, "the limit pause");
  const r = await d.api("PATCH", T(t.id), { provider: "gemini" });
  expect(r.status).toBe(200);
  expect(r.data).toMatchObject({ running: false, outcome: "stopped", provider: "gemini" });
  expect((await d.api("POST", `${T(t.id)}/desk/resume`, {})).status).toBe(202);
  const first = await until(() => agyLog(d.env.FAKE_AGY_LOG).find((l) => l.method === "session/prompt" && promptOf(l).includes("Tidy the settings")) ?? null, 30_000, "Gemini's first turn");
  const text = promptOf(first);
  expect(text).toContain("# Hand-off from Claude");
  expect(text).toContain("Claude reached its usage limit");
  // Not a "fresh chat" of the same AI: no note about an old, long chat, no fresh prompt's extras.
  expect(text).not.toContain("chose not to continue the earlier conversation");
  expect(text).not.toContain("Earlier work on this ticket is in");
  const after = await until(async () => {
    const x = await ticket(t.id);
    return x.sessionStarted === true && !x.running ? x : null;
  }, 30_000, "the Gemini run to end");
  expect(after).toMatchObject({ provider: "gemini", conversationProvider: "gemini" });
  expect(after.outcome).not.toBe("limit");
  const m = meta(t.id);
  expect(m.handoffPending ?? null).toBeNull();
  expect(m.freshSession ?? false).toBe(false);
  expect(m.earlierSessions.at(-1)).toMatchObject({ sessionId: paused.sessionId, provider: "claude", handoff: { from: "claude", to: "gemini", reason: "limit" } });
}, 90_000);

test("a Gemini ticket hands off to Grok", async () => {
  const created = await d.api("POST", `${P}/tickets`, {
    title: "Rename the menu", body: "## Target design\nUser skipped mockups\nAgreed design: Call it Tools.",
    provider: "gemini", mode: "auto", status: "ready",
  });
  expect(created.status).toBe(201);
  const t = created.data;
  const done = await until(async () => {
    const x = await ticket(t.id);
    return x.outcome && !x.running ? x : null;
  }, 30_000, "the Gemini run to end");
  expect(done.conversationProvider).toBe("gemini");
  const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "grok" });
  expect(r.status).toBe(202);
  expect(r.data.handoff).toMatchObject({ from: "gemini", to: "grok", reason: "choice", earlier: 0 });
  expect(r.data.handoff.summary).toStartWith("# Hand-off from Gemini");
  const first = await until(() => agyLog(d.env.FAKE_GROK_LOG).find((l) => l.method === "session/prompt" && promptOf(l).includes("# Hand-off from Gemini")) ?? null, 30_000, "Grok's first turn");
  expect(promptOf(first)).toContain("You take over from Gemini");
  expect(promptOf(first)).not.toContain("chose not to continue the earlier conversation");
  const after = await until(async () => {
    const x = await ticket(t.id);
    return x.sessionStarted === true && !x.running ? x : null;
  }, 30_000, "the Grok run to end");
  expect(after).toMatchObject({ provider: "grok", conversationProvider: "grok" });
  expect(meta(t.id).earlierSessions[0]).toMatchObject({ sessionId: done.sessionId, provider: "gemini", handoff: { from: "gemini", to: "grok" } });
}, 90_000);

test("an AI that isn't signed in is refused with what to do", async () => {
  const t = await claudeChat("Signed out target");
  writeFileSync(d.env.FAKE_CODEX_STATE, JSON.stringify({ signedOut: true }));
  try {
    expect((await d.api("POST", "/api/providers/refresh", {})).data.find((p: any) => p.id === "codex").signedIn).toBe(false);
    const o = await d.api("GET", `${T(t.id)}/handoff`);
    expect(o.data.ais[0]).toMatchObject({ id: "codex", ready: false, why: "Codex isn't signed in." });
    const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" });
    expect(r.status).toBe(409);
    expect(r.data.error).toBe("Codex isn't signed in. Set it up in Settings, then hand the ticket over.");
    const p = await d.api("PATCH", T(t.id), { provider: "codex" });
    expect(p.status).toBe(409);
    expect(meta(t.id)).toMatchObject({ conversationProvider: "claude", sessionId: t.sessionId });
  } finally {
    rmSync(d.env.FAKE_CODEX_STATE, { force: true });
    await d.api("POST", "/api/providers/refresh", {});
  }
}, 60_000);

test("ticket settings before chat and after Planning reach the next work run", async () => {
  const tag = s.set("desk-plan", [{ summary: "Keep the blue button." }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Keep the button", body: tag, mode: "auto" })).data;
  const save = (who: string, model: string | null, effort: string | null) => d.api("POST", `${T(t.id)}/desk/settings`, { who, model, effort });
  expect((await d.api("POST", `${P}/huddle-presets`, { name: "draw", provider: "claude", prompt: "You draw.", model: "opus", effort: "high" })).status).toBe(201);
  expect((await save("draw", null, null)).data).toMatchObject({ teammate: "draw", running: false, model: "opus", effort: "high" });
  expect(s.runs("desk-plan")).toHaveLength(0);
  await d.api("PATCH", T(t.id), { status: "planning" });
  const plan = await until(async () => {
    const x = await ticket(t.id);
    return !x.running && x.sessionStarted ? x : null;
  }, 30_000, "the Planning chat");
  const args = s.runs("desk-plan")[0].args;
  expect(args[args.indexOf("--model") + 1]).toBe("opus");
  expect(args[args.indexOf("--effort") + 1]).toBe("high");
  expect((await save("codex", "gpt-fake-mini", "high")).status).toBe(400);
  expect((await ticket(t.id)).sessionId).toBe(plan.sessionId);
  const saved = (await save("codex", "gpt-fake-mini", "low")).data;
  expect(saved).toMatchObject({ running: false, status: "planning", provider: "codex", sessionStarted: false });
  expect(saved.earlierSessions[0].sessionId).toBe(plan.sessionId);
  expect((await d.api("GET", `${T(t.id)}/conversation?earlier=0`)).status).toBe(200);
  expect((await d.api("PATCH", T(t.id), { status: "ready", freshChat: true })).status).toBe(200);
  const turn = await until(() => codexLog().find(l => l.method === "turn/start" && l.params.input[0].text.includes("Keep the button")) ?? null, 30_000, "the work run");
  expect(turn.params.input[0].text).toContain("# Hand-off");
  expect(turn.params.effort).toBe("low");
  expect(codexLog().some(l => l.method === "thread/start" && l.params.model === "gpt-fake-mini")).toBe(true);
}, 90_000);

test("carry on at a Planning ticket's desk hands over without starting; Start work starts the new one with the summary; undo brings the planner back", async () => {
  const tag = s.set("plan-carry", [{ summary: "Planned the blue button." }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Plan the blue button", body: tag, mode: "auto" })).data;
  await d.api("PATCH", T(t.id), { status: "planning" });
  const plan = await until(async () => {
    const x = await ticket(t.id);
    return !x.running && x.sessionStarted ? x : null;
  }, 30_000, "the Planning chat");
  const turns = () => codexLog().filter(l => l.method === "turn/start" && l.params.input[0].text.includes("Plan the blue button"));
  const r = await d.api("POST", `${T(t.id)}/desk/carry`, { who: "codex" });
  expect(r.status).toBe(202);
  expect(r.data.ticket).toMatchObject({ running: false, status: "planning", provider: "codex", sessionStarted: false, handoffPending: true });
  expect(r.data.handoff).toMatchObject({ from: "claude", to: "codex" });
  // Nothing starts by itself: no Codex turn, still idle in Planning.
  await Bun.sleep(1500);
  expect(turns()).toHaveLength(0);
  expect(await ticket(t.id)).toMatchObject({ running: false, status: "planning", sessionStarted: false });
  expect((await d.api("GET", `${T(t.id)}/conversation?earlier=0`)).status).toBe(200);
  // Undo puts the planner and its chat back.
  expect((await d.api("POST", `${T(t.id)}/desk/undo`, {})).status).toBe(200);
  expect(await ticket(t.id)).toMatchObject({ running: false, status: "planning", sessionId: plan.sessionId, conversationProvider: "claude" });
  // Hand over again, then Start work: Codex opens with the summary.
  expect((await d.api("POST", `${T(t.id)}/desk/carry`, { who: "codex" })).status).toBe(202);
  expect((await d.api("PATCH", T(t.id), { status: "ready" })).status).toBe(200);
  const turn = await until(() => turns()[0] ?? null, 30_000, "the work run");
  expect(turn.params.input[0].text).toContain("# Hand-off");
  // Leave the board idle for the next test.
  await until(async () => { const x = await ticket(t.id); return !x.running && x.status !== "ready" && x.status !== "in_progress" ? x : null; }, 30_000, "the work run to end");
}, 90_000);

const opening = (t: any) => ({
  updatedAt: t.updatedAt, who: t.desk?.who || t.teammate || "claude", ai: t.conversationProvider || t.provider || "claude",
  model: t.model ?? null, effort: t.effort ?? null, ultracode: t.ultracode ?? null,
  sessionRevision: t.sessionId == null ? null : new Bun.CryptoHasher("sha256").update(t.sessionId).digest("hex"),
});

test("ticket settings reject a stale handoff and same-seat save without touching the pending chat", async () => {
  const t = await claudeChat("Two windows");
  expect((await d.api("POST", `${P}/huddle-presets`, { name: "paper", provider: "claude", prompt: "Keep the paper.", model: "opus", effort: "high" })).status).toBe(201);
  const save = (view: any, who: string, effort: string) => d.api("POST", `${T(t.id)}/desk/settings`, { who, model: "sonnet", effort, expected: opening(view) });
  const first = await save(t, "paper", "high");
  expect(first.status).toBe(200);
  const dir = join(d.home, "profiles", SLUG, "tickets", t.id);
  const summary = readFileSync(join(dir, "handoff-0.md"), "utf8");
  const before = meta(t.id);
  expect(before).toMatchObject({ handoffPending: true, teammatePrompt: "Keep the paper.", model: "sonnet", effort: "high" });
  expect((await save(t, "claude", "low")).status).toBe(409);
  expect(meta(t.id)).toEqual(before);
  expect(existsSync(join(dir, "handoff-1.md"))).toBe(false);
  // A different conversation alone must invalidate the draft even if two updates share a timestamp.
  const wrongChat = await save({ ...first.data, sessionId: t.sessionId }, "paper", "low");
  expect(wrongChat.status).toBe(409);
  expect(JSON.stringify(wrongChat.data)).toContain("reopen");
  expect(meta(t.id)).toEqual(before);
  const second = await save(first.data, "paper", "medium");
  expect(second.status).toBe(200);
  const changed = meta(t.id);
  expect(changed).toMatchObject({ sessionId: before.sessionId, teammatePrompt: before.teammatePrompt, handoffPending: true, effort: "medium" });
  expect((await save(first.data, "paper", "low")).status).toBe(409);
  expect(meta(t.id)).toEqual(changed);
  expect(readFileSync(join(dir, "handoff-0.md"), "utf8")).toBe(summary);
  expect(await ticket(t.id)).toMatchObject({ running: false, runCount: t.runCount });
}, 60_000);

// A ticket keeps the Ultracode choice it was saved with, but runs use only the board's (contracts/api.md): each round sets
// the board to the opposite of its ticket.
test("ticket settings preserve legacy Ultracode on a model edit and Claude teammate switch; the run uses the board's", async () => {
  expect((await d.api("POST", `${P}/huddle-presets`, { name: "pencil", provider: "claude", prompt: "Draw." })).status).toBe(201);
  for (const [i, who] of ["claude", "pencil", "pencil"].entries()) {
    const key = "legacy-" + i;
    const t = (await d.api("POST", `${P}/tickets`, { title: key, body: s.set(key, [{ summary: "ok" }]), mode: "auto", effort: "high" })).data;
    const file = join(d.home, "profiles", SLUG, "tickets", t.id, "ticket.md");
    // The board looks for a related ticket in the background and writes its answer to this file, on an empty board a
    // moment after the ticket is made: a hand edit at that moment would be lost. "Not related" ends that check first.
    expect((await d.api("PATCH", T(t.id), { parentSuggestion: null })).status).toBe(200);
    expect(meta(t.id).parentChecked).toBe(true);
    writeFileSync(file, readFileSync(file, "utf8").replace(/^effort: high$/m, "effort: ultracode" + (i === 2 ? "\nultracode: false" : "")));
    await until(async () => (await ticket(t.id)).effort === "ultracode" || null, 10_000, "legacy ticket");
    const board = i === 2;
    expect((await d.api("PATCH", P, { ultracode: board })).status).toBe(200);
    const saved = await d.api("POST", `${T(t.id)}/desk/settings`, { who, model: "sonnet", effort: i ? null : "xhigh" });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ running: false, ultracode: i !== 2 });
    expect(s.runs(key)).toHaveLength(0);
    await d.api("PATCH", T(t.id), { status: "ready" });
    const run = await until(() => s.runs(key)[0] ?? null, 30_000, "next Claude run");
    expect(JSON.parse(run.args[run.args.indexOf("--settings") + 1]).ultracode ?? false).toBe(board);
    expect(meta(t.id).ultracode).toBe(!board);
    expect((await d.api("GET", P)).data.ultracode).toBe(board);
  }
  expect((await d.api("PATCH", P, { ultracode: false })).status).toBe(200);
}, 120_000);

test("ticket settings use only supported inherited effort on a restricted model and reset", async () => {
  expect((await d.api("POST", `${P}/huddle-presets`, { name: "scribe", provider: "codex", prompt: "Write.", model: "gpt-fake-1", effort: "high" })).status).toBe(201);
  const create = async (title: string) => (await d.api("POST", `${P}/tickets`, { title, body: title, mode: "auto" })).data;
  const t = await create("Restricted effort");
  const other = await create("Unchanged");
  const before = meta(other.id);
  const save = (model: string | null, effort: string | null) => d.api("POST", `${T(t.id)}/desk/settings`, { who: "scribe", model, effort });
  expect((await save("gpt-fake-mini", "high")).status).toBe(400);
  expect((await save("gpt-fake-mini", null)).status).toBe(200);
  expect(await ticket(t.id)).toMatchObject({ model: "gpt-fake-mini", effort: "low", running: false });
  expect((await save(null, null)).data).toMatchObject({ model: "gpt-fake-1", effort: "high", running: false });
  expect((await save("gpt-fake-mini", null)).status).toBe(200);
  expect(meta(other.id)).toEqual(before);
  await d.api("PATCH", T(t.id), { status: "ready" });
  const turn = await until(() => codexLog().find(l => l.method === "turn/start" && l.params.input[0].text.includes("Restricted effort")) ?? null, 30_000, "next Codex run");
  expect(turn.params.effort).toBe("low");
}, 60_000);

// Last: Codex stays at its limit for the rest of the file.
test("an AI at its usage limit is refused", async () => {
  const c = (await d.api("POST", `${P}/tickets`, { title: "Codex runs out", body: "Work until the plan runs out: LIMIT", provider: "codex", mode: "auto", status: "ready" })).data;
  await until(async () => {
    const x = await ticket(c.id);
    return x.outcome === "limit" && !x.running ? x : null;
  }, 30_000, "the Codex run to hit its limit");
  const t = await claudeChat("Limit target");
  const o = await d.api("GET", `${T(t.id)}/handoff`);
  expect(o.data.ais[0]).toMatchObject({ id: "codex", ready: true, atLimit: true });
  const r = await d.api("POST", `${T(t.id)}/handoff`, { provider: "codex" });
  expect(r.status).toBe(409);
  expect(r.data.error).toMatch(/^Codex is at its usage limit( until .+)?: pick another AI\.$/);
  expect((await d.api("PATCH", T(t.id), { provider: "codex" })).status).toBe(409);
  expect(meta(t.id)).toMatchObject({ conversationProvider: "claude", sessionId: t.sessionId });
}, 60_000);

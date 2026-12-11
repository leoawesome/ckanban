// Outside-in contract: which AI works a ticket (contracts/api.md "Which AI", GET /api/providers). The ticket and board
// fields (`provider`, `codexModel`, `codexEffort`, Task models rows with `provider`), model names checked per AI, the
// AI a main ticket's tool tickets get written on them, `conversationProvider` saved by the first run, a change of AI
// once a conversation exists (a hand-off), and a Codex ticket's run on the fake `codex app-server`
// (test/fixtures/fake-codex.ts): its thread saved as the conversation, its steps in the run log, the board's tools
// with the run's identity, and plain words when Codex isn't signed in. A Gemini ticket's run on the fake `agy acp`
// (test/fixtures/fake-agy.ts): its session saved, its steps logged, a main ticket's asks answered by its rights, Stop,
// signed out and its quota (which fills its plan meter from `agy usage --json`). A Grok ticket's run on the same fake as `grok agent stdio`: signed in with the cached
// sign-in, Grok's tool shapes, a message mid-run, Stop, signed out and its monthly limit (and its meter). The fake Claude's "call" mode makes the main ticket's create calls (see board-families.test.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { parseTicketFile, readJsonl } from "./files";
import { schemaProblems } from "./schema";
import { phone, writeRemoteJson } from "./phone";
import { asUser } from "./user-browser";

let d: Daemon;
const SLUG = "ai";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;
const CALL_MARK = "CONTRACT-PROVIDER-PLAN";
const dir = mkdtempSync(join(tmpdir(), "ck-contract-providers-"));
const calls = join(dir, "calls.json");
const out = join(dir, "call-out.jsonl");

beforeAll(async () => {
  writeFileSync(calls, "[]");
  d = await startDaemon({ env: { FAKE_CALLS_FILE: calls, FAKE_CALL_OUT: out, FAKE_CALL_MATCH: CALL_MARK } });
  expect((await d.api("POST", "/api/profiles", { name: "AI", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", SLUG, "tickets", id, "ticket.md"), "utf8")).meta;
const ticket = async (id: string) => (await d.api("GET", T(id))).data;
const create = async (body: Record<string, unknown>) => d.api("POST", `${P}/tickets`, body);

describe("GET /api/providers", () => {
  test("lists Claude, Codex, Gemini and Grok, with setup, models and capabilities, never an email", async () => {
    const r = await d.api("GET", "/api/providers");
    expect(r.status).toBe(200);
    expect(r.data.map((p: any) => p.id)).toEqual(["claude", "codex", "gemini", "grok"]);
    const [claude, codex, gemini, grok] = r.data;
    expect(claude).toMatchObject({ id: "claude", name: "Claude", installed: true, account: null });
    expect(claude.models.map((m: any) => m.id)).toEqual(["opus", "fable", "sonnet", "haiku"]);
    expect(claude.models[0].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(claude.capabilities).toEqual({ contextPanel: true, rewind: true, branch: true, terminal: true, connections: true, usageMeter: true, artifacts: true, slashCommands: true, contextTotal: true, browser: true, steer: true });
    expect("usage" in claude).toBe(true);
    // The fake Codex: signed in on a plan, its listed models with their efforts (never "ultra"), no Claude-only feature.
    expect(codex).toMatchObject({ id: "codex", name: "Codex", installed: true, signedIn: true, plan: "plus", account: null, usage: null });
    expect(codex.models).toEqual([
      { id: "gpt-fake-1", label: "GPT Fake 1", efforts: ["low", "medium", "high"], default: true, defaultEffort: "medium" },
      { id: "gpt-fake-mini", label: "GPT Fake Mini", efforts: ["low"], default: false, defaultEffort: "low" },
    ]);
    // Codex: Rewind and Fork from here (a copy of its thread before a turn), Branch, its plan meter (header, Usage tab),
    // its terminal and its total context use; every other board feature stays off.
    expect(Object.entries(codex.capabilities).filter(([, v]) => v).map(([k]) => k).sort()).toEqual(["branch", "contextTotal", "rewind", "steer", "terminal", "usageMeter"]);
    // The fake agy: signed in, one model per base id with the efforts its ids carry (agy's own default effort: high).
    expect(gemini).toMatchObject({ id: "gemini", name: "Gemini", installed: true, signedIn: true, plan: null, account: null, usage: null });
    expect(gemini.models).toEqual([
      { id: "gemini-fake", label: "Gemini high", efforts: ["low", "medium", "high", "xhigh"], default: true, defaultEffort: "high" },
      { id: "gemini-mini", label: "Gemini low", efforts: ["low"], default: false, defaultEffort: null },
    ]);
    // Branch, opens in a terminal; the plan meter (`agy usage --json`, polled in the background, so not asked yet at start) and the total context use.
    expect(Object.entries(gemini.capabilities).filter(([, v]) => v).map(([k]) => k).sort()).toEqual(["branch", "contextTotal", "terminal", "usageMeter"]);
    // The fake grok: signed in (`grok whoami`), Grok's own models only (`grok models` also lists another company's),
    // each with Grok's four efforts, high by default.
    expect(grok).toMatchObject({ id: "grok", name: "Grok", installed: true, signedIn: true, plan: null, account: null, usage: null });
    expect(grok.models).toEqual([
      { id: "grok-fake", label: "Grok Fake", efforts: ["low", "medium", "high", "xhigh"], default: true, defaultEffort: "high" },
      { id: "grok-mini", label: "Grok Mini", efforts: ["low", "medium", "high", "xhigh"], default: false, defaultEffort: "high" },
    ]);
    expect(Object.entries(grok.capabilities).filter(([, v]) => v).map(([k]) => k).sort()).toEqual(["branch", "contextTotal", "terminal", "usageMeter"]);
    // The account's email never leaves the probe.
    expect(r.text).not.toMatch(/@/);
    // Kept: a second answer is the same.
    expect((await d.api("GET", "/api/providers")).data.map((p: any) => p.installed)).toEqual([true, true, true, true]);
  });

  test("Check again probes once more and answers with the new state", async () => {
    writeFileSync(d.env.FAKE_CODEX_STATE, JSON.stringify({ signedOut: true }));
    try {
      const r = await d.api("POST", "/api/providers/refresh", {});
      expect(r.status).toBe(200);
      expect(r.data.find((p: any) => p.id === "codex")).toMatchObject({ installed: true, signedIn: false, plan: null });
      expect((await d.api("GET", "/api/providers")).data[1].signedIn).toBe(false);
    } finally {
      rmSync(d.env.FAKE_CODEX_STATE, { force: true });
    }
    expect((await d.api("POST", "/api/providers/refresh", {})).data[1].signedIn).toBe(true);
  });
});

describe("Codex default", () => {
  test("is the model Codex's own config sets, listed even when Codex doesn't offer it", async () => {
    writeFileSync(d.env.FAKE_CODEX_STATE, JSON.stringify({ configModel: "gpt-fake-config", configEffort: "high" }));
    try {
      const codex = (await d.api("POST", "/api/providers/refresh", {})).data.find((p: any) => p.id === "codex");
      expect(codex.models.filter((m: any) => m.default).map((m: any) => m.id)).toEqual(["gpt-fake-config"]);
      expect(codex.models[0]).toEqual({ id: "gpt-fake-config", label: "gpt-fake-config", efforts: ["low", "medium", "high"], default: true, defaultEffort: "high" });
      expect(codex.models.map((m: any) => m.id)).toEqual(["gpt-fake-config", "gpt-fake-1", "gpt-fake-mini"]);
    } finally {
      rmSync(d.env.FAKE_CODEX_STATE, { force: true });
    }
    const after = (await d.api("POST", "/api/providers/refresh", {})).data.find((p: any) => p.id === "codex");
    expect(after.models.find((m: any) => m.default).id).toBe("gpt-fake-1");
  });
});

describe("the board's AI settings", () => {
  test("provider, codexModel and codexEffort are checked and saved; null clears", async () => {
    expect((await d.api("PATCH", P, { provider: "gpt" })).status).toBe(400);
    expect((await d.api("PATCH", P, { codexModel: "opus" })).status).toBe(400);
    expect((await d.api("PATCH", P, { codexEffort: "turbo" })).status).toBe(400);
    const ok = await d.api("PATCH", P, { provider: "claude", codexModel: "gpt-6-luna", codexEffort: "low" });
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ provider: "claude", codexModel: "gpt-6-luna", codexEffort: "low" });
    expect((await d.api("PATCH", P, { geminiModel: "opus" })).status).toBe(400);
    expect((await d.api("PATCH", P, { geminiEffort: "max" })).data.error).toContain("is not a Gemini effort level");
    const gem = await d.api("PATCH", P, { geminiModel: "gemini-fake", geminiEffort: "low" });
    expect(gem.data).toMatchObject({ geminiModel: "gemini-fake", geminiEffort: "low" });
    expect((await d.api("PATCH", P, { provider: null })).data.provider).toBeNull();
    expect(schemaProblems("profile.schema.json", JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "profile.json"), "utf8")), SLUG)).toEqual([]);
  });

  test("the helpers' AI picks are checked and saved; Claude saves as null; the front desk is user only and refuses Grok", async () => {
    const user = (body: unknown) => asUser(d.url, "PATCH", P, body);
    expect((await d.api("PATCH", P, { huddleProvider: "gpt" })).data.error).toContain("huddleProvider: \"gpt\" is not an AI");
    // A script or run can't pick the front desk's AI.
    expect((await d.api("PATCH", P, { frontDeskProvider: "codex" })).status).toBe(403);
    const grok = await user({ frontDeskProvider: "grok" });
    expect(grok.status).toBe(400);
    expect(grok.data.error).toContain("Grok can't run the Telegram front desk");
    expect((await user({ frontDeskProvider: "codex" })).data.error).toContain("Codex can't run the Telegram front desk");
    expect((await user({ helperProvider: "codex" })).data.error).toContain("Codex can't run short helper answers");
    const ok = await user({ huddleProvider: "grok", frontDeskProvider: "gemini", helperProvider: "gemini" });
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({ huddleProvider: "grok", frontDeskProvider: "gemini", helperProvider: "gemini" });
    // Sending the saved front desk AI again (every Save does) is fine from a script; changing it isn't.
    expect((await d.api("PATCH", P, { frontDeskProvider: "gemini", name: "AI" })).status).toBe(200);
    expect(schemaProblems("profile.schema.json", JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "profile.json"), "utf8")), SLUG)).toEqual([]);
    const back = await user({ huddleProvider: "claude", frontDeskProvider: null, helperProvider: "" });
    expect(back.data).toMatchObject({ huddleProvider: null, frontDeskProvider: null, helperProvider: null });
  });

  test("a Task models row may pick an AI, with that AI's names", async () => {
    const bad = await d.api("PATCH", P, { taskModels: { review: { provider: "codex", model: "fable", effort: "high" } } });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toContain("is not a Codex model");
    expect((await d.api("PATCH", P, { taskModels: { review: { provider: "nope", model: "fable", effort: "high" } } })).status).toBe(400);
    const ok = await d.api("PATCH", P, { taskModels: { review: { provider: "codex", model: "gpt-6.2-sol", effort: "high" }, test: { provider: "codex", model: "", effort: "" } } });
    expect(ok.status).toBe(200);
    expect(ok.data.taskModels).toEqual({ review: { provider: "codex", model: "gpt-6.2-sol", effort: "high" }, test: { provider: "codex", model: "", effort: "" } });
  });
});

describe("a ticket's provider", () => {
  test("is checked, saved, and decides which model names it takes", async () => {
    const bad = await create({ title: "Bad AI", provider: "gpt" });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toBe('"gpt" is not an AI. Use "claude", "codex", "gemini" or "grok".');
    expect((await create({ title: "Mixed", provider: "codex", model: "opus" })).status).toBe(400);
    expect((await create({ title: "Mixed 2", model: "gpt-6.2-sol" })).status).toBe(400);
    expect((await create({ title: "Codex effort", provider: "codex", model: "gpt-6.2-sol", effort: "ultra" })).status).toBe(201);
    const c = await create({ title: "A Codex ticket", provider: "codex", model: "gpt-6.2-sol", effort: "high" });
    expect(c.status).toBe(201);
    expect(c.data).toMatchObject({ provider: "codex", model: "gpt-6.2-sol", effort: "high" });
    expect(meta(c.data.id)).toMatchObject({ provider: "codex", model: "gpt-6.2-sol" });
    // Missing: inherit; nothing written.
    const plain = await create({ title: "Plain" });
    expect(plain.data.provider).toBeUndefined();
    // No conversation yet: the AI may change, and null goes back to inheriting.
    expect((await d.api("PATCH", T(plain.data.id), { provider: "codex" })).data.provider).toBe("codex");
    expect((await d.api("PATCH", T(plain.data.id), { model: "gpt-6-luna" })).status).toBe(200);
    expect((await d.api("PATCH", T(plain.data.id), { model: "opus" })).status).toBe(400);
    expect((await d.api("PATCH", T(plain.data.id), { provider: null, model: null })).data.provider).toBeNull();
    // Only the user changes it.
    expect((await d.api("PATCH", T(plain.data.id), { provider: "codex" }, { "x-ckanban-run": `${SLUG}/${plain.data.id}` })).status).toBe(403);
  });

  test("a Codex ticket runs on Codex: its thread is saved, its steps logged, its tools know the run", async () => {
    const log = () => readJsonl(d.env.FAKE_CODEX_LOG) as any[];
    const t = (await create({ title: "Run on Codex CALL-TOOL SHELL RESULT-DONE", provider: "codex", model: "gpt-fake-1", effort: "low", status: "ready", mode: "auto" })).data;
    const done = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome && !x.running ? x : null;
    }, 30_000, "the Codex run to end");
    expect(done.error ?? null).toBeNull();
    expect(done.outcome).toBe("done");
    expect(done.conversationProvider).toBe("codex");
    // Its chat opens in a terminal with Codex's own command; Planning's first-prompt launch stays Claude only.
    expect(done.resumeCommand).toMatch(/^cd '.+' && \S*codex\S* resume /);
    expect(done.resumeCommand.endsWith(` resume ${done.sessionId}`)).toBe(true);
    expect((await d.api("POST", `${T(t.id)}/planning-command`, {})).status).toBe(400);
    const start = log().find((l) => l.method === "thread/start" && l.params.config?.mcp_servers?.ckanban?.env?.CKANBAN_TICKET === `${SLUG}/${t.id}`)!;
    // The user's new ticket is a main ticket, which never edits the project: Codex works in its outputs folder, the
    // only folder it may write (notes, reports), and is told where the project is.
    expect(done.main).toBe(true);
    const outputs = join(d.home, "profiles", SLUG, "tickets", t.id, "outputs");
    expect(start.params).toMatchObject({ model: "gpt-fake-1", approvalPolicy: "never", sandbox: "workspace-write", ephemeral: false, cwd: outputs });
    expect(start.params.developerInstructions).toContain("The project folder is ");
    expect(start.params.config.mcp_servers.ckanban.default_tools_approval_mode).toBe("approve");
    const servers = start.params.config.mcp_servers;
    expect(servers.ckanban.env.CKANBAN_TICKET).toBe(`${SLUG}/${t.id}`);
    expect(servers.ckanban.env.CKANBAN_HOME).toBe(d.home);
    for (const [name, s] of Object.entries<any>(servers)) if (name !== "ckanban") expect(s.env?.CKANBAN_TICKET).toBeUndefined();
    const turn = log().find((l) => l.method === "turn/start" && l.params.input[0].text.includes("CALL-TOOL"))!;
    expect(turn.params.effort).toBe("low");
    expect(turn.params.sandboxPolicy).toMatchObject({ type: "workspaceWrite", writableRoots: [], networkAccess: true, excludeSlashTmp: true });
    // The thread id Codex picked is the ticket's conversation now.
    expect(done.sessionId).toBe(turn.params.threadId);
    const events = readJsonl(join(d.home, "profiles", SLUG, "tickets", t.id, "activity.jsonl")).map((l: any) => l.event);
    expect(events.find((e: any) => e.type === "system" && e.subtype === "init")).toMatchObject({ provider: "codex", session_id: done.sessionId, model: "gpt-fake-1" });
    const tools = events.flatMap((e: any) => (e.type === "assistant" ? e.message.content : [])).filter((b: any) => b.type === "tool_use").map((b: any) => b.name);
    expect(tools).toEqual(["mcp__ckanban__update_status", "Bash"]);
    expect(events.at(-1)).toMatchObject({ type: "result", subtype: "success" });
    // Codex's token count reaches the Context view: the total only, no breakdown, nothing started for it.
    expect(events.find((e: any) => e.subtype === "context_usage")).toMatchObject({ provider: "codex", session_id: done.sessionId, used: 12345, window: 258400 });
    const ctx = await until(async () => {
      const v = (await d.api("GET", `${T(t.id)}/context`)).data;
      return v.result ? v : null;
    }, 15_000, "the Codex ticket's context view");
    expect(ctx).toMatchObject({ state: "idle", error: null, result: { report: { used: 12345, window: 258400, percent: 4.8, categories: [], provider: "codex" } } });
    expect(existsSync(join(d.home, "profiles", SLUG, "tickets", t.id, "context.json"))).toBe(true);
    // The user's check now answers the same numbers again (nothing is started for Codex).
    writeRemoteJson(d.home, true);
    const checked = await phone(d, "POST", `${T(t.id)}/context`, {});
    expect(checked.status).toBe(200);
    expect(checked.data.result.report.used).toBe(12345);

    // A chat message carries on in the same thread.
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "And again RESULT-DONE" })).status).toBe(202);
    await until(() => log().some((l) => l.method === "thread/resume" && l.params.threadId === done.sessionId), 30_000, "the chat to resume the thread");
    await until(async () => !(await ticket(t.id)).running, 30_000, "the chat run to end");
    expect((await ticket(t.id)).sessionId).toBe(done.sessionId);
  }, 70_000);

  test("a long Codex command shows on the card and in the chat while it runs", async () => {
    const t = (await create({ title: "Long command SLEEP", provider: "codex", model: "gpt-fake-1", effort: "low", status: "ready", mode: "auto" })).data;
    const running = await until(async () => {
      const x = await ticket(t.id);
      return x.running && x.lastActivity === "Running sleep" ? x : null;
    }, 30_000, "the card to show the running command").catch(async (e) => {
      console.error(JSON.stringify(await ticket(t.id)));
      throw e;
    });
    expect(running.running).toBe(true);
    const events = readJsonl(join(d.home, "profiles", SLUG, "tickets", t.id, "activity.jsonl")).map((l: any) => l.event);
    const step = events.flatMap((e: any) => (e.type === "assistant" ? e.message.content : [])).find((b: any) => b.type === "tool_use" && b.name === "Bash");
    expect(step.input.command).toBe("sleep 300");
    expect((await d.api("POST", `${T(t.id)}/stop`, {})).status).toBeLessThan(300);
    await until(async () => !(await ticket(t.id)).running, 30_000, "the run to stop");
  }, 70_000);

  test("a Codex ticket whose Codex isn't signed in ends with what to do", async () => {
    writeFileSync(d.env.FAKE_CODEX_STATE, JSON.stringify({ signedOut: true }));
    try {
      const t = (await create({ title: "Codex signed out", provider: "codex", status: "ready", mode: "auto" })).data;
      const done = await until(async () => {
        const x = await ticket(t.id);
        return x.outcome === "failed" && !x.running ? x : null;
      }, 30_000, "the Codex run to end");
      expect(done.error).toBe("Codex isn't signed in. Run `codex login` in a terminal, then press Check again in Settings.");
    } finally {
      rmSync(d.env.FAKE_CODEX_STATE, { force: true });
    }
  }, 40_000);

  test("a Codex ticket that hits its plan limit waits for the window's reset, then continues in the same thread", async () => {
    const log = () => readJsonl(d.env.FAKE_CODEX_LOG) as any[];
    const t = (await create({ title: "Codex limit", body: "Work until the plan runs out: LIMIT", provider: "codex", model: "gpt-fake-1", effort: "low", status: "ready", mode: "auto", runCapUsd: 0.01 })).data;
    const waiting = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome === "limit" && !x.running ? x : null;
    }, 30_000, "the Codex run to hit its limit");
    // The reset is the full 5 hour window's (2 hours ahead in the fake), not a guess from the words.
    const inTwoHours = Date.now() + 7_200_000;
    expect(Math.abs(Date.parse(waiting.limit.resetAt) - inTwoHours)).toBeLessThan(60_000);
    expect(waiting.limit).toMatchObject({ provider: "codex", message: "You've hit your usage limit.", auto: true });
    expect(waiting.limit.account).toBeUndefined();
    // The dollar cap never stops a Codex run.
    expect(waiting.capHit ?? null).toBeNull();
    // The meter shows the run's report: the 5 hour window full.
    const codex = (await d.api("GET", "/api/providers")).data.find((p: any) => p.id === "codex");
    expect(codex.usage).toMatchObject({ kind: "plan", plan: "plus", from: "run", warn: true, limitReached: true, warnAt: 80 });
    expect(codex.usage.windows[0]).toMatchObject({ id: "primary", label: "5 hour", windowMinutes: 300, usedPercent: 100, warn: true, full: true });
    expect(codex.usage.windows[1]).toMatchObject({ id: "secondary", label: "weekly" });

    expect((await d.api("POST", `${T(t.id)}/limit`, { action: "continue" })).status).toBe(202);
    await until(() => log().some((l) => l.method === "thread/resume" && l.params.threadId === waiting.sessionId), 30_000, "the continue to resume the thread");
    const after = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome && x.outcome !== "limit" && !x.running ? x : null;
    }, 30_000, "the continued run to end");
    expect(after.limit ?? null).toBeNull();
    expect(log().some((l) => l.method === "turn/start" && l.params.threadId === waiting.sessionId && l.params.input[0].text.startsWith("continue"))).toBe(true);
  }, 70_000);

  test("the first run saves the conversation's AI, and a change after that hands the ticket off", async () => {
    const t = (await create({ title: "Talk first", body: "x" })).data;
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "hello" })).status).toBe(202);
    const ran = await until(async () => {
      const x = await ticket(t.id);
      return x.sessionStarted === true && !x.running ? x : null;
    }, 30_000, "the chat run to end");
    expect(ran.conversationProvider).toBe("claude");
    expect(meta(t.id).conversationProvider).toBe("claude");
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
    // The same AI again is fine.
    expect((await d.api("PATCH", T(t.id), { provider: "claude" })).status).toBe(200);
    expect((await ticket(t.id)).provider).toBe("claude");
    // Another AI: a hand-off (contracts/api.md "Hand-off to another AI"; handoff.test.ts covers it): a new chat with
    // Gemini, Claude's kept in earlierSessions. (Codex hit its plan limit in a test above, so it would be refused.)
    const moved = await d.api("PATCH", T(t.id), { provider: "gemini" });
    expect(moved.status).toBe(200);
    expect(meta(t.id)).toMatchObject({ provider: "gemini", conversationProvider: "gemini", handoffPending: true, sessionStarted: false });
    expect(meta(t.id).earlierSessions.at(-1)).toMatchObject({ sessionId: ran.sessionId, provider: "claude", handoff: { from: "claude", to: "gemini", reason: "choice" } });
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
  }, 40_000);
});

describe("a Gemini ticket runs on Gemini's agent (agy over ACP)", () => {
  const log = () => (existsSync(d.env.FAKE_AGY_LOG) ? readJsonl(d.env.FAKE_AGY_LOG) : []) as any[];

  test("its session is saved, its steps logged, its tools know the run, and a chat resumes it", async () => {
    const t = (await create({ title: "Run on Gemini CALL-TOOL SHELL EDIT RESULT-DONE", provider: "gemini", model: "gemini-fake", effort: "low", status: "ready", mode: "auto" })).data;
    expect(t).toMatchObject({ provider: "gemini", model: "gemini-fake", effort: "low" });
    const done = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome && !x.running ? x : null;
    }, 30_000, "the Gemini run to end");
    expect(done.error ?? null).toBeNull();
    expect(done.outcome).toBe("done");
    expect(done.conversationProvider).toBe("gemini");
    expect(done.resumeCommand).toMatch(/^cd '.+' && \S*agy\S* --conversation /);
    expect(done.resumeCommand.endsWith(` --conversation ${done.sessionId}`)).toBe(true);
    const started = log().find((l) => l.method === "session/new" && l.params.mcpServers.some((s: any) => s.name === "ckanban" && s.env.some((e: any) => e.name === "CKANBAN_TICKET" && e.value === `${SLUG}/${t.id}`)))!;
    expect(started).toBeTruthy();
    const own = started.params.mcpServers.find((s: any) => s.name === "ckanban");
    expect(own.env.find((e: any) => e.name === "CKANBAN_HOME").value).toBe(d.home);
    for (const s of started.params.mcpServers) if (s.name !== "ckanban") expect((s.env ?? []).some((e: any) => e.name === "CKANBAN_TICKET")).toBe(false);
    // The user's new ticket is a main ticket, which never edits the project: agy asks, and the board allows the
    // command but not a change outside the ticket's outputs folder.
    expect(done.main).toBe(true);
    expect(started.argv).toEqual(["acp"]);
    const answers = log().filter((l) => l.answer === "session/request_permission").map((l) => [l.tool, l.result.outcome.optionId]);
    expect(answers).toEqual([["call_mcp_tool", "allow"], ["run_command", "allow"], ["write_file", "deny"]]);
    // The model with its effort, then the prompt with the board's instructions after the message.
    expect(log().find((l) => l.method === "session/set_model")!.params.modelId).toBe("gemini-fake-low");
    const prompt = log().find((l) => l.method === "session/prompt")!;
    expect(prompt.params.prompt[0].text).toContain("<ckanban-context");
    // The session id agy picked is the ticket's conversation now.
    expect(done.sessionId).toBe(prompt.params.sessionId);
    const events = readJsonl(join(d.home, "profiles", SLUG, "tickets", t.id, "activity.jsonl")).map((l: any) => l.event);
    expect(events.find((e: any) => e.type === "system" && e.subtype === "init")).toMatchObject({ provider: "gemini", session_id: done.sessionId, model: "gemini-fake-low" });
    const tools = events.flatMap((e: any) => (e.type === "assistant" ? e.message.content : [])).filter((b: any) => b.type === "tool_use").map((b: any) => b.name);
    expect(tools).toEqual(["mcp__ckanban__update_status", "Bash", "Write"]);
    expect(events.at(-1)).toMatchObject({ type: "result", subtype: "success" });
    // agy's usage_update is the Context view's total.
    const ctx = await until(async () => {
      const v = (await d.api("GET", `${T(t.id)}/context`)).data;
      return v.result ? v : null;
    }, 15_000, "the Gemini ticket's context view");
    expect(ctx.result.report).toMatchObject({ used: 1000, window: 1048576, percent: 0.1, categories: [], provider: "gemini" });

    // A chat message carries on in the same session.
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "And again RESULT-DONE" })).status).toBe(202);
    await until(() => log().some((l) => l.method === "session/resume" && l.params.sessionId === done.sessionId), 30_000, "the chat to resume the session");
    await until(async () => !(await ticket(t.id)).running, 30_000, "the chat run to end");
    expect((await ticket(t.id)).sessionId).toBe(done.sessionId);
  }, 70_000);

  test("Stop during a long command cancels the prompt", async () => {
    const t = (await create({ title: "Long Gemini command SLEEP", provider: "gemini", status: "ready", mode: "auto" })).data;
    await until(async () => (await ticket(t.id)).lastActivity === "Running sleep", 30_000, "the card to show the running command");
    expect((await d.api("POST", `${T(t.id)}/stop`, {})).status).toBeLessThan(300);
    await until(async () => !(await ticket(t.id)).running, 30_000, "the run to stop");
    expect(log().some((l) => l.method === "session/cancel")).toBe(true);
  }, 70_000);

  test("signed out, it ends with what to do; at its quota it waits for the reset", async () => {
    writeFileSync(d.env.FAKE_AGY_STATE, JSON.stringify({ signedOut: true }));
    try {
      const t = (await create({ title: "Gemini signed out", provider: "gemini", status: "ready", mode: "auto" })).data;
      const done = await until(async () => {
        const x = await ticket(t.id);
        return x.outcome === "failed" && !x.running ? x : null;
      }, 30_000, "the Gemini run to end");
      expect(done.error).toBe("Gemini isn't signed in. Run `agy` in a terminal and sign in with Google, then press Check again in Settings.");
    } finally {
      rmSync(d.env.FAKE_AGY_STATE, { force: true });
    }
    const t = (await create({ title: "Gemini quota", body: "Work until the quota runs out: LIMIT", provider: "gemini", status: "ready", mode: "auto" })).data;
    const waiting = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome === "limit" && !x.running ? x : null;
    }, 30_000, "the Gemini run to hit its limit");
    expect(waiting.limit).toMatchObject({ provider: "gemini", message: "You've reached your quota limit. Resets in 2h0m0s." });
    expect(Math.abs(Date.parse(waiting.limit.resetAt) - (Date.now() + 7_200_000))).toBeLessThan(60_000);
    // The limit asks `agy usage --json` at once: 25% of the weekly bucket left is 75% used.
    const usage = await until(async () => (await d.api("GET", "/api/providers")).data.find((p: any) => p.id === "gemini").usage, 30_000, "Gemini's meter");
    expect(usage).toMatchObject({ kind: "plan", plan: null, from: "poll", warn: false, limitReached: false, warnAt: 80 });
    expect(usage.windows).toEqual([{ id: "gemini-weekly", label: "weekly", windowMinutes: 10080, usedPercent: 75, resetsAt: expect.any(String), warn: false, full: false }]);
  }, 70_000);
});

describe("a Grok ticket runs on Grok (grok agent stdio over ACP)", () => {
  const log = () => (existsSync(d.env.FAKE_GROK_LOG) ? readJsonl(d.env.FAKE_GROK_LOG) : []) as any[];

  test("it signs in, its session is saved, its steps logged, its tools know the run, and a chat resumes it", async () => {
    const t = (await create({ title: "Run on Grok CALL-TOOL SHELL EDIT RESULT-DONE", provider: "grok", model: "grok-fake", effort: "low", status: "ready", mode: "auto" })).data;
    expect(t).toMatchObject({ provider: "grok", model: "grok-fake", effort: "low" });
    const done = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome && !x.running ? x : null;
    }, 30_000, "the Grok run to end");
    expect(done.error ?? null).toBeNull();
    expect(done.outcome).toBe("done");
    expect(done.conversationProvider).toBe("grok");
    expect(done.resumeCommand).toMatch(/^cd '.+' && \S*grok\S* --resume /);
    expect(done.resumeCommand.endsWith(` --resume ${done.sessionId}`)).toBe(true);
    expect(log().slice(0, 3).map((l) => l.method)).toEqual(["initialize", "authenticate", "session/new"]);
    const started = log().find((l) => l.method === "session/new")!;
    expect(started.params.mcpServers.find((s: any) => s.name === "ckanban").env.some((e: any) => e.name === "CKANBAN_TICKET" && e.value === `${SLUG}/${t.id}`)).toBe(true);
    // A main ticket: no --always-approve; Grok asks only before the edit, and the board refuses it outside outputs.
    expect(done.main).toBe(true);
    expect(started.argv).toEqual(["--no-auto-update", "agent", "stdio"]);
    // Only the board's tool servers: Grok's own imports of the user's Cursor and Claude servers are off.
    expect(started.mcpImports).toEqual({ cursor: "false", claude: "false" });
    const answers = log().filter((l) => l.answer === "session/request_permission").map((l) => [l.tool, l.result.outcome.optionId]);
    expect(answers).toEqual([["write", "deny"]]);
    expect(log().find((l) => l.method === "session/set_model")!.params.modelId).toBe("grok-fake-low");
    const prompt = log().find((l) => l.method === "session/prompt")!;
    expect(done.sessionId).toBe(prompt.params.sessionId);
    const events = readJsonl(join(d.home, "profiles", SLUG, "tickets", t.id, "activity.jsonl")).map((l: any) => l.event);
    expect(events.find((e: any) => e.type === "system" && e.subtype === "init")).toMatchObject({ provider: "grok", session_id: done.sessionId, model: "grok-fake-low" });
    const tools = events.flatMap((e: any) => (e.type === "assistant" ? e.message.content : [])).filter((b: any) => b.type === "tool_use").map((b: any) => b.name);
    expect(tools).toEqual(["mcp__ckanban__update_status", "Bash", "Write"]);
    expect(events.at(-1)).toMatchObject({ type: "result", subtype: "success", usage: { input_tokens: 100 } });
    // No usage_update: the answer's total tokens against the model's window from session/new.
    const ctx = await until(async () => {
      const v = (await d.api("GET", `${T(t.id)}/context`)).data;
      return v.result ? v : null;
    }, 15_000, "the Grok ticket's context view");
    expect(ctx.result.report).toMatchObject({ used: 22444, window: 256000, percent: 8.8, categories: [], provider: "grok" });

    // A chat message carries on in the same session.
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "And again RESULT-DONE" })).status).toBe(202);
    await until(() => log().some((l) => l.method === "session/resume" && l.params.sessionId === done.sessionId), 30_000, "the chat to resume the session");
    await until(async () => !(await ticket(t.id)).running, 30_000, "the chat run to end");
    expect((await ticket(t.id)).sessionId).toBe(done.sessionId);
  }, 70_000);

  test("Stop during a long command cancels the prompt", async () => {
    const t = (await create({ title: "Long Grok command SLEEP", provider: "grok", status: "ready", mode: "auto" })).data;
    await until(async () => (await ticket(t.id)).lastActivity === "Running sleep", 30_000, "the card to show the running command");
    expect((await d.api("POST", `${T(t.id)}/stop`, {})).status).toBeLessThan(300);
    await until(async () => !(await ticket(t.id)).running, 30_000, "the run to stop");
    expect(log().some((l) => l.method === "session/cancel")).toBe(true);
  }, 70_000);

  test("signed out, it ends with what to do; at its monthly limit it waits for the reset", async () => {
    writeFileSync(d.env.FAKE_GROK_STATE, JSON.stringify({ signedOut: true }));
    try {
      const t = (await create({ title: "Grok signed out", provider: "grok", status: "ready", mode: "auto" })).data;
      const done = await until(async () => {
        const x = await ticket(t.id);
        return x.outcome === "failed" && !x.running ? x : null;
      }, 30_000, "the Grok run to end");
      expect(done.error).toBe("Grok isn't signed in. Run `grok login` in a terminal and sign in, then press Check again in Settings.");
    } finally {
      rmSync(d.env.FAKE_GROK_STATE, { force: true });
    }
    const t = (await create({ title: "Grok limit", body: "Work until the limit: LIMIT", provider: "grok", status: "ready", mode: "auto" })).data;
    const waiting = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome === "limit" && !x.running ? x : null;
    }, 30_000, "the Grok run to hit its limit");
    expect(waiting.limit).toMatchObject({ provider: "grok", message: "You've hit your monthly limit. Resets in 2h0m0s." });
    expect(Math.abs(Date.parse(waiting.limit.resetAt) - (Date.now() + 7_200_000))).toBeLessThan(60_000);
    // The limit asks `grok usage --json` at once: its percent as given, the plan's name, a monthly window.
    const usage = await until(async () => (await d.api("GET", "/api/providers")).data.find((p: any) => p.id === "grok").usage, 30_000, "Grok's meter");
    expect(usage).toMatchObject({ kind: "plan", plan: "Team", from: "poll", warn: false, limitReached: false });
    expect(usage.windows).toEqual([{ id: "monthly", label: "monthly", windowMinutes: null, usedPercent: 12.5, resetsAt: expect.any(String), warn: false, full: false }]);
  }, 70_000);
});

describe("a Codex ticket's Planning chat runs on Codex", () => {
  const log = () => readJsonl(d.env.FAKE_CODEX_LOG) as any[];
  const startedFor = (id: string) => log().some((l) => l.method === "thread/start" && l.params.config?.mcp_servers?.ckanban?.env?.CKANBAN_TICKET === `${SLUG}/${id}`);
  const ranOnCodex = async (id: string) => {
    await until(() => startedFor(id), 30_000, "the Planning chat to start on Codex");
    const done = await until(async () => {
      const x = await ticket(id);
      return x.sessionStarted === true && !x.running ? x : null;
    }, 30_000, "the Planning chat to end");
    expect(done.status).toBe("planning");
    expect(done.conversationProvider).toBe("codex");
    expect(meta(id).conversationProvider).toBe("codex");
  };

  test("moved from Backlog to Planning", async () => {
    const t = (await create({ title: "Plan on Codex", body: "x", provider: "codex", model: "gpt-fake-1", effort: "low" })).data;
    expect((await d.api("PATCH", T(t.id), { status: "planning" })).status).toBe(200);
    await ranOnCodex(t.id);
  }, 70_000);

  test("created straight in Planning", async () => {
    const t = (await create({ title: "Quick plan on Codex", body: "x", provider: "codex", status: "planning" })).data;
    await ranOnCodex(t.id);
  }, 70_000);

  test("a message typed on its Backlog card", async () => {
    const t = (await create({ title: "Typed on Codex", body: "x", provider: "codex" })).data;
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "shape it" })).status).toBe(202);
    await ranOnCodex(t.id);
  }, 70_000);

  test("an old started chat with no saved AI still carries on with Claude", async () => {
    const t = (await create({ title: "Old Claude chat", body: "x", provider: "codex" })).data;
    // As a ticket from before the feature: its Planning chat started, and no conversationProvider was saved.
    const file = join(d.home, "profiles", SLUG, "tickets", t.id, "ticket.md");
    // Written again until the board reads it (its own late write of the new ticket may land after the first one).
    await until(async () => {
      const raw = readFileSync(file, "utf8");
      if (!raw.includes("\nrefineStarted: true\n")) writeFileSync(file, raw.replace(/\ntitle: .*\n/, (m) => `${m}refineStarted: true\n`));
      return (await ticket(t.id)).refineStarted === true;
    }, 10_000, "the board to read the edited ticket");
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "carry on" })).status).toBe(202);
    const done = await until(async () => {
      const x = await ticket(t.id);
      return x.sessionStarted === true && !x.running ? x : null;
    }, 30_000, "the chat run to end").catch(async (e) => {
      console.error(JSON.stringify(await ticket(t.id)));
      throw e;
    });
    expect(done.conversationProvider).toBe("claude");
    expect(startedFor(t.id)).toBe(false);
  }, 40_000);
});

describe("a main ticket's tool tickets get their AI written on them", () => {
  test("from the kind's Task models row, else the main ticket's, else the board's", async () => {
    const main = (await create({ title: "The feature", body: "Plan it." })).data;
    const run = { "x-ckanban-run": `${SLUG}/${main.id}` };
    writeFileSync(calls, JSON.stringify([
      { method: "POST", path: `${P}/tickets`, headers: run, body: { title: "Build it", body: "b", kind: "build", planKey: "b" } },
      { method: "POST", path: `${P}/tickets`, headers: run, body: { title: "Review it", body: "r", kind: "review", planKey: "r", dependsOn: ["b"] } },
      { method: "POST", path: `${P}/tickets`, headers: run, body: { title: "Test it", body: "t", kind: "test", planKey: "t", dependsOn: ["b"] } },
      { method: "POST", path: `${P}/tickets`, headers: run, body: { title: "Explore on Codex", body: "e", kind: "explore", provider: "codex", planKey: "e", dependsOn: ["b"] } },
    ]));
    expect((await d.api("POST", `${T(main.id)}/chat`, { text: `${CALL_MARK}: plan` })).status).toBe(202);
    await until(() => readJsonl(out).length >= 4, 30_000, "the main ticket's run to make its calls");
    const made = readJsonl(out).slice(0, 4).map((a: any) => ({ status: a.status, t: JSON.parse(a.text) }));
    expect(made.map((m) => m.status)).toEqual([201, 201, 201, 201]);
    const by = (title: string) => made.find((m) => m.t.title === title)!.t;
    // Build: no row, main ticket on Claude: Claude with its kind's model.
    expect(by("Build it")).toMatchObject({ tool: true, provider: "claude", model: "opus", effort: "medium" });
    // Review: its row picks Codex.
    expect(by("Review it")).toMatchObject({ provider: "codex", model: "gpt-6.2-sol", effort: "high" });
    // Test: its row picks Codex with no names: the board's Codex settings.
    expect(by("Test it")).toMatchObject({ provider: "codex", model: "gpt-6-luna", effort: "low" });
    // The planner's own pick wins; Codex names from the board.
    expect(by("Explore on Codex")).toMatchObject({ provider: "codex", model: "gpt-6-luna", effort: "low" });
    expect(meta(by("Review it").id).provider).toBe("codex");
  }, 60_000);
});

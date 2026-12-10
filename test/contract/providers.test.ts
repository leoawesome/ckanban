// Outside-in contract: which AI works a ticket (contracts/api.md "Which AI", GET /api/providers). The ticket and board
// fields (`provider`, `codexModel`, `codexEffort`, Task models rows with `provider`), model names checked per AI, the
// AI a main ticket's tool tickets get written on them, `conversationProvider` saved by the first run, the refusal to
// change the AI once a conversation exists, and a Codex ticket's run ending with plain words while the board has no
// Codex code. The fake Claude's "call" mode makes the main ticket's create calls (see board-families.test.ts).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { parseTicketFile, readJsonl } from "./files";
import { schemaProblems } from "./schema";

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
  test("lists Claude and Codex, with setup, models and capabilities, never an email", async () => {
    const r = await d.api("GET", "/api/providers");
    expect(r.status).toBe(200);
    expect(r.data.map((p: any) => p.id)).toEqual(["claude", "codex"]);
    const [claude, codex] = r.data;
    expect(claude).toMatchObject({ id: "claude", name: "Claude", installed: true, account: null });
    expect(claude.models.map((m: any) => m.id)).toEqual(["opus", "fable", "sonnet", "haiku"]);
    expect(claude.models[0].efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(claude.capabilities).toEqual({ contextPanel: true, rewind: true, terminal: true, connections: true, usageMeter: true, artifacts: true, slashCommands: true });
    expect("usage" in claude).toBe(true);
    // No Codex code yet: listed, not installed, nothing to pick.
    expect(codex).toMatchObject({ id: "codex", name: "Codex", installed: false, signedIn: null, models: [], usage: null });
    expect(codex.capabilities.rewind).toBe(false);
    expect(r.text).not.toMatch(/@/);
    // Kept: a second answer is the same.
    expect((await d.api("GET", "/api/providers")).data.map((p: any) => p.installed)).toEqual([true, false]);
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
    expect((await d.api("PATCH", P, { provider: null })).data.provider).toBeNull();
    expect(schemaProblems("profile.schema.json", JSON.parse(readFileSync(join(d.home, "profiles", SLUG, "profile.json"), "utf8")), SLUG)).toEqual([]);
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
    expect(bad.data.error).toBe('"gpt" is not an AI. Use "claude" or "codex".');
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

  test("a Codex ticket's run ends at once with plain words while the board has no Codex", async () => {
    const t = (await create({ title: "Run on Codex", provider: "codex", status: "ready", mode: "auto" })).data;
    const done = await until(async () => {
      const x = await ticket(t.id);
      return x.outcome === "failed" && !x.running ? x : null;
    }, 30_000, "the Codex run to end");
    expect(done.error).toStartWith("Codex is not available on this board yet.");
    expect(done.conversationProvider).toBeUndefined();
  }, 40_000);

  test("the first run saves the conversation's AI, and the AI can't change after that", async () => {
    const t = (await create({ title: "Talk first", body: "x" })).data;
    expect((await d.api("POST", `${T(t.id)}/chat`, { text: "hello" })).status).toBe(202);
    const ran = await until(async () => {
      const x = await ticket(t.id);
      return x.sessionStarted === true && !x.running ? x : null;
    }, 30_000, "the chat run to end");
    expect(ran.conversationProvider).toBe("claude");
    expect(meta(t.id).conversationProvider).toBe("claude");
    expect(schemaProblems("ticket.schema.json", { ...meta(t.id), body: "x" }, t.id)).toEqual([]);
    const refused = await d.api("PATCH", T(t.id), { provider: "codex" });
    expect(refused.status).toBe(409);
    expect(refused.data.error).toBe("This ticket's chat is with Claude, so it can't switch to Codex: one AI can't carry on another's chat. Create a new ticket for Codex instead.");
    // The same AI again is fine.
    expect((await d.api("PATCH", T(t.id), { provider: "claude" })).status).toBe(200);
    expect((await ticket(t.id)).provider).toBe("claude");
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

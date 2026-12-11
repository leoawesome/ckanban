// Outside-in contract: handing a ticket to another AI (contracts/api.md "Hand-off to another AI", `GET`/`POST
// .../handoff`, `GET .../conversation` with a hand-off entry and `?earlier=<n>`). A Claude ticket paused at its usage
// limit goes on with Codex (the fake `codex app-server`) in a new chat whose first prompt carries the summary; the old
// chat stays readable; the refusals (same AI, unknown AI, no chat, from a run, not signed in, at its limit). A PATCH of
// `provider` hands off too (and starts at once on a ticket paused at its limit); Gemini hands off to Grok.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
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
  expect((await d.api("POST", `${T(t.id)}/chat`, { text: "hello" })).status).toBe(202);
  return until(async () => {
    const x = await ticket(t.id);
    return x.sessionStarted === true && !x.running ? x : null;
  }, 30_000, "the chat run to end");
};

test("a PATCH of the AI on a ticket paused at its limit hands off and starts the new AI with only the summary", async () => {
  const tag = s.set("limit-then-patch", [{ mode: "limit" }]);
  const t = (await d.api("POST", `${P}/tickets`, { title: "Tidy the settings", body: `Group the settings. ${tag}`, mode: "auto", status: "ready" })).data;
  const paused = await until(async () => {
    const x = await ticket(t.id);
    return x.outcome === "limit" && !x.running ? x : null;
  }, 30_000, "the limit pause");
  const r = await d.api("PATCH", T(t.id), { provider: "gemini" });
  expect(r.status).toBe(200);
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
  const t = (await d.api("POST", `${P}/tickets`, { title: "Rename the menu", body: "Call it Tools.", provider: "gemini", mode: "auto", status: "ready" })).data;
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

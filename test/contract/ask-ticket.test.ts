// Outside-in contract: ask_ticket about a ticket another AI works (Codex here, on the fake `codex app-server`). Its
// chat can't be forked into Claude, so a fresh read-only Claude run (the fake Claude) reads it with the board's tools,
// carrying an Ask pass (CKANBAN_ASK). The pass reads exactly that one ticket: its details, family and chat, nothing on
// another ticket, no change, not together with another identity, and not after its run ended; a made-up pass reads
// nothing. The answer reaches the asker's inbox as an event.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { startedFeature } from "./runs";
import { readJsonl } from "./files";

let d: Daemon;
const SLUG = "ask";
const P = `/api/profiles/${SLUG}`;
const T = (id: string) => `${P}/tickets/${id}`;
// Only the ask reader's prompt has these words, so only it runs in the fake Claude's "call" mode.
const READER = "asks a question about ticket";
const dir = mkdtempSync(join(tmpdir(), "ck-contract-ask-"));
const calls = join(dir, "calls.json");
const out = join(dir, "call-out.jsonl");

beforeAll(async () => {
  writeFileSync(calls, "[]");
  d = await startDaemon({ env: { FAKE_CALLS_FILE: calls, FAKE_CALL_OUT: out, FAKE_CALL_MATCH: READER, FAKE_ENV_PREFIXES: "CKANBAN_" } });
  expect((await d.api("POST", "/api/profiles", { name: "Ask", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const ticket = async (id: string) => (await d.api("GET", T(id))).data;
const create = async (body: Record<string, unknown>) => {
  const r = await d.api("POST", `${P}/tickets`, { body: "", ...body });
  expect(r.status).toBe(201);
  return r.data;
};
const finished = (id: string) => until(async () => {
  const x = await ticket(id);
  return x.outcome && !x.running && x.sessionId ? x : null;
}, 30_000, `${id}'s run to end`);
const launches = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []);

test("a Codex ticket is answered by a read-only Claude run that may read only that ticket", async () => {
  const main = { id: await startedFeature(d, SLUG, "The feature") };
  const other = await create({ title: "Other work", status: "ready", mode: "auto" });
  const codex = await create({ title: "Codex step RESULT-DONE", provider: "codex", model: "gpt-fake-1", effort: "low", status: "ready", mode: "auto", partOf: main.id });
  const [o, c] = [await finished(other.id), await finished(codex.id)];
  expect(c.conversationProvider).toBe("codex");
  const ask = { "x-ckanban-ask": "$CKANBAN_ASK" };
  writeFileSync(calls, JSON.stringify([
    { method: "GET", path: T(codex.id), headers: ask },
    { method: "GET", path: `${T(codex.id)}/family`, headers: ask },
    { method: "GET", path: `${P}/chat/search?ticket=${codex.id}&q=done`, headers: ask },
    { method: "GET", path: `${P}/chat/search?q=done`, headers: ask },
    { method: "GET", path: T(other.id), headers: ask },
    { method: "GET", path: `${P}/chat/search?ticket=${other.id}&q=done`, headers: ask },
    { method: "GET", path: `${P}/chat/read?ref=${encodeURIComponent(`${o.sessionId}:0`)}`, headers: ask },
    { method: "POST", path: `${T(codex.id)}/comments`, headers: ask, body: { text: "changed" } },
    { method: "GET", path: `${P}/chat/search?ticket=${codex.id}&q=done`, headers: { ...ask, "x-ckanban-run": `${SLUG}/${main.id}` } },
    { method: "GET", path: "/api/profiles", headers: ask },
  ]));

  const r = await d.api("POST", `${T(main.id)}/ask`, { target: codex.id, question: "What did you do?" }, { "x-ckanban-run": `${SLUG}/${main.id}` });
  expect(r.status).toBe(202);
  const answers = await until(() => (existsSync(out) && readJsonl(out).length >= 10 ? readJsonl(out) : null), 30_000, "the reader's calls");
  expect(answers.map((a: any) => a.status)).toEqual([200, 200, 200, 200, 403, 403, 403, 403, 403, 403]);
  // The search found the Codex chat's messages: each comes with a ref that read_chat opens.
  const found = JSON.parse(answers[2].text).text as string;
  const ref = found.match(/\[([0-9a-f-]{36}:\d+)\]/)?.[1];
  expect(ref?.startsWith(`${c.sessionId}:`)).toBe(true);

  // The reader: a new Claude conversation, read only, low effort, the board's Claude model, only the board's tools.
  const run = launches().find((l) => l.env?.CKANBAN_ASK)!;
  expect(run.env.CKANBAN_ASK.startsWith(`${SLUG}/${codex.id}/`)).toBe(true);
  expect(run.env.CKANBAN_TICKET ?? null).toBeNull();
  const args: string[] = run.args;
  const at = (flag: string) => args[args.indexOf(flag) + 1];
  expect(args).toContain("--session-id");
  expect(args).not.toContain("--resume");
  expect(args).toContain("--strict-mcp-config");
  // No built-in tools: only the board's.
  expect(at("--tools")).toBe("");
  expect(at("--disallowedTools").split(",")).toContain("Bash");
  expect(at("--effort")).toBe("low");
  expect(args.includes("--model") ? at("--model") : "").not.toBe("gpt-fake-1");
  expect(Object.keys(JSON.parse(at("--mcp-config")).mcpServers)).toEqual(["ckanban"]);
  expect(JSON.stringify(run.prompt)).toContain("which Codex works on");

  // A second reader opens that ref with its live pass: the Codex chat itself.
  writeFileSync(calls, JSON.stringify([
    { method: "GET", path: `${P}/chat/read?ref=${encodeURIComponent(ref!)}`, headers: ask },
  ]));
  const before = readJsonl(out).length;
  expect((await d.api("POST", `${T(main.id)}/ask`, { target: codex.id, question: "And then?" }, { "x-ckanban-run": `${SLUG}/${main.id}` })).status).toBe(202);
  const read = await until(() => (readJsonl(out).length > before ? readJsonl(out)[before] : null), 30_000, "the second reader's read");
  expect(read.status).toBe(200);
  expect(JSON.parse(read.text).text).toContain("fake codex done");

  // The answer reaches the asker; the pass then reads nothing.
  await until(async () => ((await ticket(main.id)).plan?.inbox ?? []).some((l: string) => l.startsWith(`answer from ${codex.id}`)) || null, 30_000, "the answer event");
  expect((await d.api("GET", T(codex.id), undefined, { "x-ckanban-ask": run.env.CKANBAN_ASK })).status).toBe(403);
  // A made-up pass reads nothing either.
  expect((await d.api("GET", T(codex.id), undefined, { "x-ckanban-ask": `${SLUG}/${codex.id}/made-up` })).status).toBe(403);
}, 120_000);

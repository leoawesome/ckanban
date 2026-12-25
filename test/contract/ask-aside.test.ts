// Outside-in contract: "Ask aside" (POST /chats with `asideOf`): a side question about a ticket whose run is at work
// starts a quick chat on a copy of its conversation. The run goes on, its conversation and its card stay untouched, and
// the side chat has its own identity.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";
import { running, Scripts, scriptDir, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
const SLUG = "aside";
const P = `/api/profiles/${SLUG}`;
const dir = mkdtempSync(join(tmpdir(), "ck-contract-aside-"));

beforeAll(async () => {
  s = new Scripts(scriptDir(dir));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", FAKE_UUIDS: "1", FAKE_ENV_PREFIXES: "CKANBAN_" } });
  await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "registry");
  writeRemoteJson(d.home, true);
  expect((await d.api("POST", "/api/profiles", { name: "Aside", path: d.project })).status).toBe(201);
  expect((await d.api("POST", `${P}/teammates/first`, { ai: "claude", name: "Editor" })).status).toBeLessThan(300);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

const launches = (): any[] => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []).filter((l: any) => !l.side && !l.args.includes("/context"));
const at = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const transcript = (sid: string) => {
  const root = join(d.env.CLAUDE_CONFIG_DIR, "projects");
  const file = (readdirSync(root, { recursive: true }) as string[]).find((f) => f.endsWith(`${sid}.jsonl`));
  return file ? readFileSync(join(root, file), "utf8") : "";
};
const chat = async (id: string) => (await d.api("GET", `${P}/chats/${id}`)).data;
const answered = (id: string) => until(async () => { const c = await chat(id); return c.running ? null : c; }, 20_000, "the side answer");
const said = async (id: string) => (await d.api("GET", `${P}/chats/${id}/conversation`)).data.entries.filter((e: any) => e.kind === "text");
const ask = (id: string, text: string) => phone(d, "POST", `${P}/chats`, { asideOf: id, text });
const start = async (title: string, name: string, gate: string) => {
  const mark = s.set(name, [{ waitFile: gate, text: "The import is built." }]);
  const r = await d.api("POST", `${P}/tickets`, { title, body: `Skip the violet rows. ${mark}`, status: "ready", mode: "auto" });
  expect(r.status, r.text).toBe(201);
  await running(d, SLUG, r.data.id);
  await until(async () => {
    const t = await view(d, SLUG, r.data.id);
    return t.sessionId && transcript(t.sessionId).includes("violet") ? t : null;
  }, 20_000, "the run's conversation");
  return r.data.id as string;
};

test("a side question works on a copy while the run goes on untouched", async () => {
  const gate = s.gate("import");
  const id = await start("Import customers", "import", gate.file);
  const before = await view(d, SLUG, id);
  const text = transcript(before.sessionId);

  const r = await ask(id, "Which rows are skipped?");
  expect(r.status, r.text).toBe(201);
  const c = r.data;
  expect(c).toMatchObject({ side: { ticketId: id, title: "Import customers" }, firstMessage: "Which rows are skipped?" });
  expect(c.sessionId).not.toBe(before.sessionId);
  expect(c.face).toStartWith("teammate:");
  expect(c.sideRun).toBeUndefined();
  await answered(c.id);

  // Launched as the ticket's run was, on the copy, as a floating chat and never as the ticket.
  const own = launches().find((l) => l.env?.CKANBAN_TICKET === `${SLUG}/${id}`);
  const side = launches().find((l) => l.env?.CKANBAN_QUICK_CHAT === `${SLUG}/${c.id}`);
  expect(side.env.CKANBAN_TICKET ?? null).toBeNull();
  expect(at(side.args, "--resume")).toBe(c.sessionId);
  // No model flag and `default` (what a resumed conversation gets) are the same model.
  expect(at(side.args, "--model") ?? "default").toBe(at(own.args, "--model") ?? "default");
  for (const flag of ["--append-system-prompt", "--effort", "--tools", "--disallowedTools", "--allowedTools", "--permission-mode"]) {
    expect([flag, at(side.args, flag)]).toEqual([flag, at(own.args, flag)]);
  }
  // The copy knows what was said and got the note once; the chat shows only its own part.
  const copy = transcript(c.sessionId);
  expect(copy).toContain("violet");
  expect(copy).toContain("This is a side question");
  expect((await said(c.id))[0]).toMatchObject({ role: "user", text: "Which rows are skipped?" });
  expect(JSON.stringify(await said(c.id))).not.toContain("violet");

  // A follow-up goes on in the same chat, without the note again.
  expect((await phone(d, "POST", `${P}/chats/${c.id}/messages`, { text: "And the rest?" })).status).toBe(200);
  await answered(c.id);
  expect(transcript(c.sessionId).split("This is a side question").length).toBe(2);
  expect((await said(c.id)).filter((e: any) => e.role === "user").map((e: any) => e.text)).toEqual(["Which rows are skipped?", "And the rest?"]);
  expect((await d.api("GET", `${P}/chats`)).data.map((x: any) => x.id)).toContain(c.id);

  // The ticket: still the same run, the same conversation, nothing queued.
  const during = await view(d, SLUG, id);
  expect(during).toMatchObject({ running: true, sessionId: before.sessionId, runCount: before.runCount, status: before.status });
  expect(during.queued ?? []).toEqual([]);
  expect(transcript(before.sessionId)).toBe(text);
  gate.release();
  const done = await settled(d, SLUG, id, (t) => t.outcome === "done");
  expect(done.sessionId).toBe(before.sessionId);
  expect(transcript(before.sessionId)).not.toContain("Which rows are skipped?");
  // Nothing works on it any more: the question belongs in its chat.
  const late = await ask(id, "Too late?");
  expect([late.status, late.data.error]).toEqual([409, "Claude has just finished on this ticket, so you can ask in its chat."]);
}, 90_000);

test("the side chat's pass is no pass for the ticket, and a question that can't be asked makes no chat", async () => {
  const gate = s.gate("menu");
  const id = await start("Print the menu", "menu", gate.file);
  const count = async () => (await d.api("GET", `${P}/chats`)).data.length;
  const had = await count();
  expect((await ask(id, "  ")).status).toBe(400);
  expect((await ask("t_20260101_none", "Hello?")).status).toBe(404);
  expect(await count()).toBe(had);
  const c = (await ask(id, "What is left?")).data;
  await answered(c.id);
  const side = launches().find((l) => l.env?.CKANBAN_QUICK_CHAT === `${SLUG}/${c.id}`);
  // What the ticket's own run may write (its card's note and plan) is refused to the side chat, even when it names the ticket.
  for (const [path, body] of [["note", { text: "Mine now" }], ["run-plan", { items: [{ text: "Mine now", state: "doing" }] }]] as const) {
    const r = await d.api("POST", `${P}/tickets/${id}/${path}`, body, { "x-ckanban-run": `${SLUG}/${id}`, "x-ckanban-team-pass": side.env.CKANBAN_TEAM_TOKEN ?? "" });
    expect([path, r.status]).toEqual([path, 403]);
  }
  expect(JSON.stringify(await view(d, SLUG, id))).not.toContain("Mine now");
  gate.release();
  await settled(d, SLUG, id);
}, 60_000);

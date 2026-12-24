// Outside-in contract: a Mac with only Codex. Welcoming the first teammate gives it the board's jobs (contracts/api.md
// `POST /teammates/first`), done through Codex's locked call alone, and the board doesn't alert about a Claude Code that
// nothing uses. Gemini first gets no job; without any other AI the alert still comes.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";

const B = "/api/profiles/red";
const NO_CLAUDE = "The board can't find Claude Code";
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** A new data folder without Claude Code; `out`: the AIs that are signed out. */
async function start(out: string[]): Promise<Daemon> {
  const env: Record<string, string> = { CKANBAN_CLAUDE_BIN: "/nonexistent/claude" };
  const d = await startDaemon({
    env: { ...env, ...Object.fromEntries(out.map((ai) => [`FAKE_${ai}_STATE`, join(import.meta.dir, "../fixtures/signed-out.json")])) },
  });
  await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30_000, "bot list");
  mkdirSync(join(d.project, "red"));
  expect((await d.api("POST", "/api/profiles", { name: "red", path: join(d.project, "red") })).status).toBe(201);
  return d;
}
const ready = (d: Daemon, ais: string) =>
  until(async () => (await d.api("GET", `${B}/teammate-gallery`)).data.ais.filter((a: any) => a.ready).map((a: any) => a.id).join() === ais, 30_000, `ready: ${ais}`);
const alerts = async (d: Daemon) => JSON.stringify((await d.api("GET", "/api/messages")).data);
const jobs = async (d: Daemon) => (await d.api("GET", `${B}/teammates`)).data.jobs.filter((j: any) => j.kind !== "schedule").map((j: any) => [j.id, j.who, j.off]);

test("only Codex: Welcome gives it both jobs, Say it simpler answers through the locked call", async () => {
  const d = await start(["AGY", "GROK"]);
  try {
    await ready(d, "codex");
    const made = await d.api("POST", `${B}/teammates/first`, { ai: "codex", name: "Pip" });
    expect(made.status, made.text).toBe(201);
    const id = made.data.default;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(read(join(d.home, "teammates.json")).jobs).toEqual({ alerts: id, small: id });
    expect(await jobs(d)).toEqual([["alerts", id, null], ["small", id, null]]);
    // Alerts names it.
    const by = await until(async () => (await d.api("GET", "/api/helper")).data.by, 30_000, "somebody watches the alerts");
    expect(by.label).toBe("Pip");

    const t = (await d.api("POST", `${B}/tickets`, { title: "Long", body: "LONG-REPLY", status: "ready", mode: "auto" })).data;
    const reply = await until(async () => {
      const all = (await d.api("GET", `${B}/tickets/${t.id}/conversation`)).data.entries ?? [];
      return all.find((e: any) => e.role === "assistant" && e.text.includes("lot of words"));
    }, 30_000, "a long reply");
    const simple = await d.api("POST", `${B}/tickets/${t.id}/simplify`, { uuid: reply.uuid });
    expect(simple.status, simple.text).toBe(200);
    expect(simple.data).toMatchObject({ text: "In plain words: it is done.", by: { label: "Pip" } });
    const calls = readJsonl(d.env.FAKE_CODEX_LOG).filter((c: any) => c.method === "thread/start" && c.params.isolatedDynamicTools);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.params).toMatchObject({ ephemeral: true, dynamicTools: [], environments: [] });
  } finally {
    await d.stop();
  }
}, 90_000);

test("only Codex: no alert about a Claude Code that nothing uses, and it isn't marked as told", async () => {
  const d = await start(["AGY", "GROK"]);
  try {
    await ready(d, "codex");
    const status = await until(async () => {
      const s = (await d.api("GET", "/api/claude-signin")).data.status;
      return s.checked ? s : null;
    }, 30_000, "the sign-in check");
    expect(status.warning).toBe("missing");
    await Bun.sleep(1500);
    expect(await alerts(d)).not.toContain(NO_CLAUDE);
    const told = join(d.home, "claude-signin.json");
    if (existsSync(told)) expect(read(told).missingTold).not.toBe(true);
  } finally {
    await d.stop();
  }
}, 60_000);

test("only Gemini: the first teammate gets no job that reads text from outside", async () => {
  const d = await start(["CODEX", "GROK"]);
  try {
    await ready(d, "gemini");
    expect((await d.api("POST", `${B}/teammates/first`, { ai: "gemini", name: "Pip" })).status).toBe(201);
    const file = join(d.home, "teammates.json");
    expect(existsSync(file) ? read(file).jobs ?? {} : {}).toEqual({});
    for (const [, who, off] of await jobs(d)) {
      expect(who).toBeNull();
      expect(off).toContain("Choose a teammate on Claude, Codex or Grok");
    }
  } finally {
    await d.stop();
  }
}, 60_000);

test("no AI at all: the alert about Claude Code still comes", async () => {
  const d = await start(["CODEX", "AGY", "GROK"]);
  try {
    await until(async () => (await alerts(d)).includes(NO_CLAUDE), 30_000, "the alert");
  } finally {
    await d.stop();
  }
}, 60_000);

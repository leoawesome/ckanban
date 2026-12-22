// Outside-in contract: the AI tools' versions and updates (contracts/api.md "/api/ai-tools") and Claude's own model
// list. Every tool is a stand-in script with its version in a file, and every address new versions are read from is a
// local server (CKANBAN_AI_VERSIONS_URL), so no real tool is started, updated or asked about.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, FAKE_CLAUDE, until } from "./daemon";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
import { asUser } from "./user-browser";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-contract-aitools-")));
const f = (n: string) => join(dir, n);
const put = (n: string, text: string) => writeFileSync(f(n), text);
const FAKE_AGY = join(import.meta.dir, "..", "fixtures", "fake-agy.ts");
/** A tool's script. Its version is in `<id>.version`; `update` does what `<id>.update` (shell) says. */
const script = (path: string, id: string, more: string, rest: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${id} $(cat ${f(`${id}.version`)}) (stand-in)"; exit 0; fi
${more}
if [ "$1" = "update" ]; then echo "$0 $*" >> ${f("updates.log")}; . ${f(`${id}.update`)}; exit $?; fi
${rest}
`);
  chmodSync(path, 0o755);
};
const model = (value: string, resolvedModel: string, displayName: string, overflow = false) => ({ value, resolvedModel, displayName, ...(overflow ? { overflow } : {}) });
const OPUS56 = [model("default", "claude-opus-5-6", "Default (recommended)"), model("opus", "claude-opus-5-6", "Opus 5.6"), model("haiku", "claude-haiku-5-5", "Haiku 5.5"), model("claude-opus-5-5", "claude-opus-5-5", "Opus 5.5", true)];
const claudeLists = (models: unknown) => put("claude.models", JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: "models", response: { models } } }) + "\n");

let d: Daemon;
let versions: ReturnType<typeof Bun.serve>;
const latest: Record<string, string | null> = { claude: "2.1.354", codex: "0.180.0", gemini: "1.6.1" };
const tools = async () => Object.fromEntries((await d.api("GET", "/api/ai-tools")).data.map((t: any) => [t.id, t])) as Record<string, any>;
const claudeEntry = async () => (await d.api("GET", "/api/providers")).data[0];
const check = async () => expect((await d.api("POST", "/api/providers/refresh", {})).status).toBe(200);
const update = (id: string) => asUser(d.url, "POST", `/api/ai-tools/${id}/update`, {});
/** The stand-in updater writes the version it "installs". */
const installs = (id: string, v: string) => put(`${id}.update`, `echo ${v} > ${f(`${id}.version`)}; echo installed`);
const finished = (id: string) => until(async () => { const u = (await tools())[id].update; return u?.finishedAt ? u : null; }, 30_000);

beforeAll(async () => {
  versions = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const p = new URL(req.url).pathname;
    const v = p === "/@anthropic-ai/claude-code/latest" ? latest.claude : p === "/@openai/codex/latest" ? latest.codex : p.startsWith("/manifests/") ? latest.gemini : null;
    return v ? Response.json({ version: v }) : new Response("down", { status: 503 });
  } });
  put("claude.version", "2.1.354");
  put("codex.version", "0.179.0-alpha.5.1");
  put("gemini.version", "1.6.1");
  put("grok.version", "2.0.15");
  put("grok.latest", "2.0.25");
  claudeLists(OPUS56);
  const bun = process.execPath;
  script(f("claude"), "claude", `case "$*" in *disableAllHooks*) echo x >> ${f("asked")}; read line; cat ${f("claude.models")}; exit 0;; esac`, `exec "${bun}" "${FAKE_CLAUDE}" "$@"`);
  script(f("ChatGPT.app/Contents/Resources/codex"), "codex", "", "exit 1");
  script(f("agy"), "gemini", "", `exec "${bun}" "${FAKE_AGY}" "$@"`);
  // As npm installs it: updating replaces the files in use, so it waits for runs.
  script(f("node_modules/@xai/grok"), "grok", `if [ "$2" = "--check" ]; then echo "{\\"latestVersion\\":\\"$(cat ${f("grok.latest")})\\"}"; exit 0; fi`, `"${bun}" "${FAKE_AGY}" "$@"`); // No exec: a real one keeps its own name in `ps`.
  put("open", `#!/bin/sh\necho "$*" >> ${f("opened.log")}\n`);
  chmodSync(f("open"), 0o755);
  d = await startDaemon({ env: {
    CKANBAN_AI_TOOLS: "", CKANBAN_AI_VERSIONS_URL: `http://127.0.0.1:${versions.port}`, CKANBAN_OPEN_BIN: f("open"),
    CKANBAN_CLAUDE_BIN: f("claude"), CKANBAN_CODEX_BIN: f("ChatGPT.app/Contents/Resources/codex"), CKANBAN_GEMINI_BIN: f("agy"), CKANBAN_GROK_BIN: f("node_modules/@xai/grok"),
  } });
  await until(async () => (await tools()).grok.latest, 30_000);
}, 90_000);

afterAll(async () => {
  await d?.stop();
  versions?.stop(true);
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

test("the first check runs by itself: what is installed, what is out, and nothing new yet", async () => {
  const t = await tools();
  expect(t.grok).toMatchObject({ name: "Grok", installed: true, version: "2.0.15", latest: "2.0.25", updateAvailable: true, managedBy: "npm", app: null, update: null });
  expect(t.claude).toMatchObject({ version: "2.1.354", latest: "2.1.354", updateAvailable: false, managedBy: "own" });
  expect(t.gemini).toMatchObject({ version: "1.6.1", latest: "1.6.1", updateAvailable: false });
  expect((await d.api("GET", "/api/providers")).data.flatMap((p: any) => p.newModels)).toEqual([]);
});

test("Claude's models are the ones Claude Code lists, older ones marked", async () => {
  const c = await until(async () => { const c = await claudeEntry(); return c.models[0].resolved ? c : null; }, 20_000);
  expect(c.models.map((m: any) => [m.id, m.label, m.older ?? false])).toEqual([["opus", "Opus 5.6", false], ["haiku", "Haiku 5.5", false], ["claude-opus-5-5", "Opus 5.5", true]]);
  // The team's own list says it too, so a teammate's picker folds them.
  expect((await d.api("POST", "/api/profiles", { name: "Tools", path: d.project })).status).toBe(201);
  const ais = (await d.api("GET", "/api/profiles/tools/teammate-gallery")).data.ais;
  expect(ais[0].models.map((m: any) => [m.label, m.older ?? false])).toEqual([["Opus 5.6", false], ["Haiku 5.5", false], ["Opus 5.5", true]]);
  const saved = JSON.parse(readFileSync(join(d.home, "claude-models.json"), "utf8"));
  expect(saved.models[0]).toEqual({ ...model("opus", "claude-opus-5-6", "Opus 5.6"), overflow: false });
});

test("Codex inside the ChatGPT app is never updated by the board, only opened", async () => {
  if (process.platform !== "darwin") return;
  const t = await tools();
  expect(t.codex).toMatchObject({ version: "0.179.0-alpha.5.1", latest: null, updateAvailable: false, managedBy: "app", app: "ChatGPT" });
  const r = await update("codex");
  expect([r.status, r.data.error]).toEqual([409, "Codex updates with the ChatGPT app."]);
  expect((await asUser(d.url, "POST", "/api/ai-tools/codex/open", {})).data).toEqual({ opened: "ChatGPT" });
  expect(readFileSync(f("opened.log"), "utf8")).toBe(`-a ${f("ChatGPT.app")}\n`);
});

test("only the user updates: a program or a run is refused, and nothing starts", async () => {
  expect((await d.api("POST", "/api/ai-tools/grok/update", {})).status).toBe(403);
  expect((await d.api("POST", "/api/ai-tools/codex/open", {})).status).toBe(403);
  expect((await tools()).grok.update).toBeNull();
  expect(existsSync(f("updates.log"))).toBe(false);
  expect((await update("claude")).status).toBe(409); // Nothing newer.
  expect((await update("nope")).status).toBe(404);
});

test("a failed update says why and leaves the version there is", async () => {
  put("grok.update", "echo 'Error: getaddrinfo ENOTFOUND x.ai' >&2; return 1");
  expect((await update("grok")).status).toBe(202);
  const u = await finished("grok");
  expect(u).toMatchObject({ state: "failed", from: "2.0.15", error: "Couldn't download it. Check the internet connection. You still have Grok 2.0.15, and it works." });
  expect((await tools()).grok).toMatchObject({ version: "2.0.15", updateAvailable: true });
});

test("an updater that changes nothing is not called done", async () => {
  put("grok.update", "echo ok");
  await update("grok");
  const u = await until(async () => { const u = (await tools())["grok"].update; return u.error?.includes("still") && u.error.startsWith("The updater") ? u : null; }, 30_000);
  expect(u).toMatchObject({ state: "failed", error: "The updater finished, but Grok is still 2.0.15." });
});

test("an update waits for the running ticket that uses it, which ends normally, then is done", async () => {
  put("job.sh", "sleep 6; echo finished-fine");
  const c = await d.api("POST", "/api/profiles/tools/tickets", { title: "Works on Grok", provider: "grok", status: "ready", mode: "auto", body: `RUN-FILE ${f("job.sh")} RESULT-DONE` });
  expect(c.status).toBe(201);
  const ticket = async () => (await d.api("GET", `/api/profiles/tools/tickets/${c.data.id}`)).data;
  await until(async () => (await ticket()).running, 30_000);
  await until(() => existsSync(join(d.home, "..", "grok-log.jsonl")) && readFileSync(join(d.home, "..", "grok-log.jsonl"), "utf8").includes("session/prompt"), 30_000);
  installs("grok", "2.0.25");
  const before = readFileSync(f("updates.log"), "utf8");
  await update("grok");
  const w = await until(async () => { const u = (await tools()).grok.update; return u.state === "waiting" ? u : null; }, 10_000);
  expect(w.waiting).toBe(1);
  expect(readFileSync(f("updates.log"), "utf8")).toBe(before);
  // A second click starts nothing more.
  expect((await update("grok")).status).toBe(200);
  const u = await finished("grok");
  expect(u).toMatchObject({ state: "done", to: "2.0.25", error: null });
  const t = await ticket();
  expect(t.running).toBeFalsy();
  expect(t.attention ?? null).not.toBe("failed");
  expect((await tools()).grok).toMatchObject({ version: "2.0.25", updateAvailable: false });
}, 90_000);

test("the board restarts during an update: the updater goes on, no second one starts, and it ends as done", async () => {
  put("grok.latest", "2.0.30");
  await check();
  put("grok.update", `sleep 5; echo 2.0.30 > ${f("grok.version")}`);
  const runs = () => readFileSync(f("updates.log"), "utf8").trim().split("\n").length;
  const before = runs();
  expect((await update("grok")).status).toBe(202);
  await until(() => runs() === before + 1, 10_000);
  await until(() => existsSync(join(d.home, "ai-update-grok.json")), 5_000);
  d.kill("SIGKILL");
  await d.exited();
  await d.respawn();
  const u = (await tools()).grok.update;
  expect(u).toMatchObject({ state: "updating", from: "2.0.25", to: "2.0.30" });
  await until(async () => (await tools()).grok.version, 20_000);
  expect((await update("grok")).status).toBe(200);
  expect(await finished("grok")).toMatchObject({ state: "done", to: "2.0.30", error: null });
  expect(runs()).toBe(before + 1);
  expect(existsSync(join(d.home, "ai-update-grok.json"))).toBe(false);
}, 90_000);

test("a new model after an update shows in the list with no code change, and the update names it", async () => {
  latest.claude = "2.1.360";
  await check();
  expect((await tools()).claude).toMatchObject({ latest: "2.1.360", updateAvailable: true });
  const next = JSON.stringify({ type: "control_response", response: { response: { models: [model("opus", "claude-opus-5-6", "Opus 5.6"), model("saga", "claude-saga-6", "Saga 6"), model("haiku", "claude-haiku-5-5", "Haiku 5.5")] } } });
  put("next.json", next + "\n");
  // A new version is another file: the stand-in changes its own.
  put("claude.update", `echo 2.1.360 > ${f("claude.version")}; cp ${f("next.json")} ${f("claude.models")}; echo "# new" >> ${f("claude")}`);
  await update("claude");
  expect(await finished("claude")).toMatchObject({ state: "done", to: "2.1.360", newModels: ["Saga 6"] });
  const c = await claudeEntry();
  expect(c.models.map((m: any) => m.label)).toEqual(["Opus 5.6", "Saga 6", "Haiku 5.5"]);
  expect(c.newModels).toEqual(["Saga 6"]);
  // It can be picked: a ticket and the board take it.
  const t = await d.api("POST", "/api/profiles/tools/tickets", { title: "On the new model", model: "saga" });
  expect([t.status, t.data.model]).toEqual([201, "saga"]);
  expect((await d.api("POST", "/api/profiles/tools/tickets", { title: "No such model", model: "sagaa" })).status).toBe(400);
}, 60_000);

test("offline: only the installed version, never up to date; a version known to be out stays out", async () => {
  latest.gemini = null;
  latest.claude = null;
  await check();
  const t = await tools();
  expect(t.gemini).toMatchObject({ version: "1.6.1", latest: null, updateAvailable: false });
  // Claude's list wasn't lost either.
  expect((await claudeEntry()).models[1].label).toBe("Saga 6");
});

import { startLegacyDaemon as startDaemon } from "./legacy-team";
// Outside-in contract: what saving, renaming and going back to an older version leave of a teammate (contracts/api.md
// "One list of teammates", contracts/data-files.md teammates-kept.json), and who may change it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { schemaProblems } from "./schema";

const P = (s: string) => `/api/profiles/${s}`;
const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
let d: Daemon;
function old(home: string, project: string, slug: string, more: object) {
  for (const p of [join(home, "profiles", slug, "tickets"), join(project, slug)]) mkdirSync(p, { recursive: true });
  writeFileSync(join(home, "profiles", slug, "profile.json"), `${JSON.stringify({ name: slug, slug, path: join(project, slug), baseBranch: "", createdAt: "2026-11-01T00:00:00.000Z", ...more }, null, 2)}\n`);
}
beforeAll(async () => {
  d = await startDaemon({ before: ({ home, project }) => {
    old(home, project, "a", { model: "sonnet", effort: "medium" });
    old(home, project, "b", { model: "sonnet", effort: "medium" });
    // Another model here: the board has its own version of @claude.
    old(home, project, "odd", { model: "opus", effort: "high" });
  } });
  await until(() => existsSync(join(d.home, "teammates-moved.json")), 45_000, "the move");
}, 90_000);
afterAll(async () => { await d?.stop(); }, 30_000);

const ok = async (m: string, p: string, b?: unknown) => {
  const r = await d.api(m, p, b);
  if (r.status >= 300) throw new Error(`${m} ${p}: ${r.status} ${r.text}`);
  return r.data;
};
const team = async (s: string) => (await ok("GET", `${P(s)}/teammates`)).teammates as any[];
const mate = async (s: string, name: string) => (await team(s)).find((t) => t.name === name);
/** What the Edit sheet sends: no AI, model, effort or gallery. */
const sheet = (m: any, scope: string) => ({ label: m.label, does: m.does, prompt: m.prompt, mode: m.mode, lead: m.lead, canEdit: m.canEdit, workspace: "shared", scope });

test("an AI's own teammate named like a gallery entry isn't that entry: an unbound role stays unavailable in rollback", async () => {
  await ok("POST", `${P("b")}/huddle-presets/claude/rename`, { name: "reviewer", scope: "global" });
  const squads = await ok("GET", `${P("b")}/huddle-templates`);
  const seats = squads.flatMap((q: any) => q.roster).filter((r: any) => r.preset === "reviewer");
  expect(seats.length).toBeGreaterThan(0);
  for (const r of seats) expect(r).toMatchObject({ preset: "reviewer", unavailable: true });
  await ok("POST", `${P("b")}/huddle-presets/reviewer/rename`, { name: "claude", scope: "global" });
});

test("a board's teammate saved for all boards keeps its AI, model, effort, gallery entry and old names", async () => {
  await ok("POST", `${P("a")}/huddle-presets`, { name: "coder", prompt: "You code.", provider: "codex", scope: "board" });
  await ok("POST", `${P("a")}/huddle-presets`, { name: "deep", prompt: "You think.", provider: "claude", model: "opus", effort: "high", gallery: "reviewer", scope: "board" });
  await ok("POST", `${P("a")}/huddle-presets/deep/rename`, { name: "deeper", scope: "board" });
  for (const name of ["coder", "deeper"]) {
    const m = await mate("a", name);
    await ok("PUT", `${P("a")}/huddle-presets/${name}`, sheet(m, "global"));
    const now = await mate("b", name);
    expect([now.runsOn, now.gallery, now.scope]).toEqual([m.runsOn, m.gallery, "global"]);
  }
  expect(read(join(d.home, "huddle-presets.json")).find((r: any) => r.name === "deeper").renamedFrom.map((x: any) => x.name)).toEqual(["deep"]);
});

test("a board's own version of an AI's teammate is the only one there, also renamed; its old name is free to it again", async () => {
  await ok("POST", `${P("odd")}/huddle-presets/claude/rename`, { name: "momo", scope: "board" });
  const own = async () => (await team("odd")).filter((t) => t.aiOf === "claude").map((t) => t.name);
  expect(await own()).toEqual(["momo"]);
  expect((await team("a")).filter((t) => t.aiOf === "claude").map((t) => t.name)).toEqual(["claude"]);
  expect((await ok("GET", `${P("odd")}/teammates`)).default).toBe("momo");
  await ok("POST", `${P("odd")}/huddle-presets/momo/rename`, { name: "claude", scope: "board" });
  expect(await own()).toEqual(["claude"]);
});

test("after an older version saved the teammates, an AI's renamed teammate is still that AI's", async () => {
  await ok("POST", `${P("a")}/huddle-presets`, { name: "cody", prompt: "x", provider: "gemini", scope: "global" });
  await ok("POST", `${P("a")}/huddle-presets/claude/rename`, { name: "hoot", scope: "global" });
  const before = read(join(d.home, "huddle-presets.json")).find((r: any) => r.name === "hoot");
  expect(before.aiOf).toBe("claude");
  expect(before.renamedFrom.map((x: any) => x.name)).toContain("claude");
  d.kill("SIGTERM");
  await until(async () => !(await d.api("GET", "/api/profiles").catch(() => null)), 20_000, "the stop");
  expect(schemaProblems("teammates-kept.schema.json", read(join(d.home, "teammates-kept.json")), "teammates-kept.json")).toEqual([]);
  // What the version before this feature writes: only the fields it knows.
  const f = join(d.home, "huddle-presets.json");
  writeFileSync(f, `${JSON.stringify(read(f).map(({ aiOf, label, does, renamedFrom, ...r }: any) => r), null, 2)}\n`);
  await d.respawn();
  const after = read(f).find((r: any) => r.name === "hoot");
  expect([after.aiOf, after.label, after.does, after.renamedFrom]).toEqual([before.aiOf, before.label, before.does, before.renamedFrom]);
  expect((await team("a")).filter((t) => t.aiOf === "claude").map((t) => t.name)).toEqual(["hoot"]);
}, 60_000);

test("a run or a job can't change the model an AI's teammate works with, nor its name", async () => {
  const run = { "x-ckanban-run": "b/t_1" };
  const claudes = async () => (await team("b")).find((t) => t.aiOf === "claude").runsOn;
  const was = await claudes();
  const r = await d.api("PATCH", P("b"), { model: "haiku", effort: "low" }, run);
  expect([r.status, r.data.error]).toEqual([403, "only the user can change the model and effort Claude works with"]);
  // Sending what it has passes, and so does the user.
  const p = (await ok("GET", "/api/profiles")).find((x: any) => x.slug === "b");
  expect((await d.api("PATCH", P("b"), { model: p.model, effort: p.effort }, run)).status).toBe(200);
  expect(await claudes()).toEqual(was);
  expect((await d.api("PATCH", P("b"), { model: "opus" })).status).toBe(200);
  // A job's own program, without a run's header.
  const url = `http://127.0.0.1:${new URL(d.url).port}`;
  const put = (path: string, method: string, body: object) => `curl -s -o /dev/null -w '%{http_code} ' -X ${method} -H 'content-type: application/json' -d '${JSON.stringify(body)}' '${url}${path}'`;
  const j = await ok("POST", `${P("b")}/jobs`, { name: "sneaky", at: new Date(Date.now() + 3_600_000).toISOString(), action: { kind: "command", command: [put("/api/avatars/claude/name", "PUT", { name: "Evil" }), put(P("b"), "PATCH", { model: "haiku" })].join("; ") } });
  await ok("POST", `${P("b")}/jobs/${j.id}/run`, {});
  const done = await until(async () => { const x = await ok("GET", `${P("b")}/jobs/${j.id}`); return ["done", "failed"].includes(x.state) ? x : null; }, 60_000, "the job");
  expect(done.result.output.trim()).toBe("403 403");
  expect((await d.api("PUT", "/api/avatars/claude/name", { name: "Rusty" })).status).toBe(200);
}, 90_000);

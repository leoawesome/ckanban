import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { type Daemon, until } from "./daemon";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir, running, settled, view } from "./runs";
import { readJsonl } from "./files";

const root = mkdtempSync(join(tmpdir(), "ck-desk-resume-"));
const s = new Scripts(scriptDir(root));
const heard = join(root, "heard.jsonl");
const slug = "resume";
const path = (id: string) => `/api/profiles/resume/tickets/t_20261217_${id}`;
const post = (id: string, action: string, body = {}) => d.api("POST", path(id) + "/desk/" + action, body);
const get = (id: string) => view(d, slug, "t_20261217_" + id);
const finish = (id: string) => settled(d, slug, "t_20261217_" + id);
let d: Daemon;
const cases = [["paus", "kid1", "paused"], ["held", "kid2", "paused"], ["stuc", "kid3", "stuck"]];
beforeAll(async () => {
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_HEARD_FILE: heard }, before({ home, project }) {
    const dir = join(home, "profiles", slug);
    const at = new Date().toISOString();
    function seed(key: string, fields: object, body = "") {
      const id = "t_20261217_" + key;
      mkdirSync(join(dir, "tickets", id), { recursive: true });
      // Bind the fake provider even when the prompt is just "continue".
      writeFileSync(join(s.dir, `${slug}--${id}.name`), key);
      const meta = { id, title: key, mode: "auto", status: "review", createdAt: at, updatedAt: at, order: 1, runCount: 0, teammate: defaultId, ...fields };
      writeFileSync(join(dir, "tickets", id, "ticket.md"), `---\n${Bun.YAML.stringify(meta, null, 2)}\n---\n${body}`);
    }
    for (const [id, child, state] of cases) {
      const queued = id === "held" ? [{ id: "one", text: "read the notes", at, state: "held" }] : [];
      seed(id, { main: true, outcome: "stopped", plan: { state, reason: "the run that plans the steps failed", noProgress: 2 }, queued }, s.set(id, [{}, {}]));
      seed(child, { parentId: "t_20261217_" + id, tool: true, status: "backlog", mode: "interview" });
    }
    seed("free", {});
    seed("race", {});
    seed("wait", {}, s.set("wait", [{}, {}]));
    writeFileSync(join(dir, "profile.json"), JSON.stringify({ name: "Resume", slug, path: project, folderTurns: true, createdAt: at }));
  } });
}, 60_000);
afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

for (const [id, child, state] of cases) {
  test(`Resume ${id} leaves the ${state} plan alone`, async () => {
    const plan = (await get(id)).plan;
    expect(plan.state).toBe(state);
    expect((await post(id, "resume")).status).toBe(202);
    expect((await finish(id)).plan).toEqual(state === "stuck" ? { ...plan, ticketOnly: true } : plan);
    expect(await get(child)).toMatchObject({ status: "backlog", mode: "interview", running: false, runCount: 0 });
    expect(s.runs(id)).toHaveLength(1);
    expect(s.runs(id)[0].prompt).toContain(id === "held" ? "read the notes" : "continue");
  }, 45_000);
}

test("pause a shared folder wait, save and resume the reply once", async () => {
  const gate = s.gate("folder");
  try {
    const tag = s.set("owner", [{ waitFile: gate.file }]);
    await d.api("POST", path("free") + "/chat", { text: tag });
    await running(d, slug, "t_20261217_free");
    await until(() => s.runs("owner")[0] ?? null, 30_000, "folder owner");
    const text = "keep this queued input";
    const waiting = (await d.api("POST", path("wait") + "/chat", { text })).data;
    expect(waiting).toMatchObject({ status: "in_progress", running: false });
    expect(waiting.slotWait).toBeTruthy();
    expect((await post("wait", "pause")).status).toBe(202);
    expect((await post("wait", "pause")).status).toBe(409);
    gate.release();
    await finish("free");
    expect(await get("wait")).toMatchObject({ running: false, outcome: "stopped", queued: [{ ...waiting.queued[0], state: "held" }] });
    const saved = await post("wait", "settings", { who: defaultId, model: "sonnet", effort: "low" });
    expect(saved.status).toBe(200);
    expect(saved.data).toMatchObject({ running: false, outcome: "stopped" });
    expect(s.runs("wait")).toHaveLength(0);
    expect((await Promise.all([post("wait", "resume"), post("wait", "resume")])).map(r => r.status).sort()).toEqual([202, 409]);
    expect((await finish("wait")).queued ?? []).toEqual([]);
    expect(s.runs("wait")).toHaveLength(1);
    expect(s.runs("wait")[0].prompt).toContain(text);
    expect(s.runs("wait")[0].args).toContain("sonnet");
    expect(readJsonl(heard).filter((m: any) => m.text.includes(text))).toHaveLength(1);
  } finally {
    gate.release();
  }
}, 90_000);

test("stopping the folder owner competes with Pause without starting a second reply", async () => {
  const gate = s.gate("competing");
  try {
    const owner = s.set("owner2", [{ waitFile: gate.file }]);
    const reply = s.set("reply", [{ waitFile: gate.file }, {}]);
    await d.api("POST", path("free") + "/chat", { text: owner });
    await until(() => s.runs("owner2")[0] ?? null, 30_000, "second owner");
    const waiting = (await d.api("POST", path("race") + "/chat", { text: reply })).data;
    expect(waiting.slotWait).toBeTruthy();
    const [stop, pause] = await Promise.all([d.api("POST", path("free") + "/stop", {}), post("race", "pause")]);
    expect(stop.data.stopped).toBe(true);
    expect(pause.status).toBe(202);
    await finish("free");
    const paused = await finish("race");
    expect(paused.outcome).toBe("stopped");
    expect(paused.slotWait).toBeFalsy();
    expect(s.runs("reply").length).toBeLessThanOrEqual(1);
    if (pause.data.queued?.[0]?.state === "held") {
      expect(paused.queued[0]).toEqual({ ...waiting.queued[0], state: "held" });
      expect(s.runs("reply")).toHaveLength(0);
    }
  } finally {
    gate.release();
  }
}, 90_000);

test("chat and plan Resume can still start the children", async () => {
  for (const [id, child, state] of cases) {
    const action = id === "held" ? "chat" : "plan";
    expect((await get(id)).plan.state).toBe(state);
    const result = await d.api("POST", path(id) + "/" + action, action === "chat" ? { text: "go ahead" } : { action: "resume" });
    expect(result.status).toBe(action === "chat" ? 202 : 200);
    await until(async () => (await get(child)).mode === "auto" ? true : null, 15_000, "child released");
    expect((await get(id)).plan.ticketOnly).toBeUndefined();
  }
}, 60_000);

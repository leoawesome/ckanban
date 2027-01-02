// Exercise real dispatch and recovery. Only the teammates are scripted.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon as startDaemon } from "./huddle-bots";
import { Scripts, scriptDir, settled, view } from "./runs";

const root = mkdtempSync(join(tmpdir(), "ck-build-start-"));
const s = new Scripts(scriptDir(root));
const slug = "starts";
const T = `/api/profiles/${slug}/tickets`;
const ready = { method: "PATCH", path: T + "/{ticket}", body: { status: "ready" } };
const design = "## Target design\nUser skipped mockups\nAgreed design: Keep the compact list.";
let d: Daemon;

beforeAll(async () => {
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Starts", path: d.project })).status).toBe(201);
}, 60_000);
afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

async function main(body: string): Promise<string> {
  const r = await d.api("POST", T, { title: "List UI", main: true, status: "planning", mode: "auto", body });
  expect(r.status).toBe(201);
  expect(r.data.status).toBe("planning");
  // Planning runs a first refinement before the user speaks.
  await settled(d, slug, r.data.id, t => !!t.runEndedAt);
  return r.data.id;
}
const card = (id: string, status = "ready") => d.api("PATCH", T + "/" + id, { status });
async function chat(id: string, text: string) {
  expect((await d.api("POST", T + "/" + id + "/chat", { text, typed: true })).status).toBe(202);
}
async function tasks(id: string) {
  const r = await d.api("GET", T + "/" + id + "/family");
  expect(r.data[0].id).toBe(id);
  return r.data.slice(1);
}
function task(name: string, kind = "build") {
  return { method: "POST", path: T, body: { title: name, kind, planKey: name, body: `## Objective\nDo ${name}. [fake:${name}]` } };
}
async function complete(id: string, name: string) {
  const m = await settled(d, slug, id, t => t.plan?.state === "done");
  expect(m.status).toBe("review");
  const rows = await tasks(id);
  expect(rows).toHaveLength(1);
  expect(rows[0].status).toBe("done");
  expect((await view(d, slug, rows[0].id)).runCount).toBe(1);
  expect(s.runs(name).map(r => r.ticket)).toEqual([slug + "/" + rows[0].id]);
  return m.runCount;
}

test("implementation waits for the move, explore, design and review can run in Planning", async () => {
  for (const name of ["forbidden", "research", "sketch", "audit"]) s.set(name, [{}]);
  const marker = s.set("planning", [{ outputs: { "mockups/list.html": "<main>List</main>" } }, { calls: [task("forbidden"), task("research", "explore"), task("sketch", "design"), task("audit", "review")] }]);
  const id = await main(marker + "\n" + design);
  const chosen = join(d.home, "profiles", slug, "tickets", id, "outputs/mockups/list.html");
  const saved = await d.api("PATCH", T + "/" + id, { body: marker + "\n## Target design\n" + chosen });
  expect(saved.status).toBe(200);
  await chat(id, "Go ahead with the design");
  await until(() => s.out("planning").length === 4);
  expect(s.out("planning").map(a => a.status)).toEqual([400, 201, 201, 201]);
  expect(s.out("planning")[0].data.error).toContain("start building");
  for (const name of ["research", "sketch", "audit"]) {
    await until(() => s.runs(name).length > 0);
    expect(s.runs(name)).toHaveLength(1);
  }
  expect((await settled(d, slug, id, t => t.plan?.state === "done")).status).toBe("planning");
  expect(await tasks(id)).toHaveLength(3);
  expect(s.runs("sketch")[0].args.join(" ")).toContain(join(d.home, "profiles", slug, "tickets", id, "outputs/mockups"));
  expect(s.runs("forbidden")).toHaveLength(0);
}, 60_000);

test("missing UI decision blocks both card moves and an explicit chat request", async () => {
  const id = await main(s.set("missing", [{}, { calls: [ready] }]));
  for (const status of ["ready", "in_progress"]) {
    const r = await card(id, status);
    expect(r.status).toBe(400);
    expect(r.data.error).toContain("Target design");
  }
  await chat(id, "Start building");
  await until(() => s.out("missing").length === 1);
  expect(s.out("missing")[0].status).toBe(400);
  expect((await settled(d, slug, id)).status).toBe("planning");
  expect(await tasks(id)).toHaveLength(0);
}, 45_000);

for (const restart of [false, true]) {
  test("explicit chat start" + (restart ? " interrupted at handoff" : " and restart after completion"), async () => {
    const name = restart ? "recovered" : "normal";
    const gate = s.gate(name);
    s.set(name, [{}, {}]);
    const marker = s.set(name + "main", [
      {},
      { calls: [ready, ready], waitFile: gate.file },
      { calls: [{ method: "GET", path: T + "/{ticket}" }, task(name), task(name)] },
      {},
    ]);
    const id = await main(marker + "\n" + design);
    try {
      await chat(id, "Start building");
      await until(() => s.out(name + "main").length >= 2);
      for (const move of s.out(name + "main")) expect(move).toMatchObject({ status: 200, data: { selfMove: "ready" } });
      expect(await tasks(id)).toHaveLength(0);
      if (restart) {
        d.kill("SIGKILL");
        await d.exited();
      }
    } finally {
      gate.release();
    }
    if (restart) await d.respawn();
    await until(() => s.out(name + "main").length >= 5, 20_000, "implementation requests");
    const [, , started, first, replay] = s.out(name + "main");
    expect(started.data.status).toBe("in_progress");
    expect(first.status).toBe(201);
    expect(replay).toMatchObject({ status: 200, data: { reused: true, id: first.data.id } });
    const count = await complete(id, name);
    if (!restart) {
      d.kill();
      await d.respawn();
      expect(await complete(id, name)).toBe(count);
    }
  }, 90_000);
}

for (const status of ["ready", "in_progress"]) {
  test("concurrent card starts via " + status + ", question and resume", async () => {
    const gate = s.gate(status);
    const worker = s.gate(status + "worker");
    const name = status + "task";
    s.set(name, [{ waitFile: worker.file }, {}]);
    const marker = s.set(status, [{}, { waitFile: gate.file, status: "questions", text: "Which list?" }, {}, {}]);
    const id = await main(marker + "\n" + design);
    try {
      const moves = await Promise.all([card(id, status), card(id, status)]);
      expect(moves.some(r => r.status === 200)).toBe(true);
      await until(() => s.runs(status).length > 1);
      expect((await view(d, slug, id)).status).toBe("in_progress");
      expect([200, 409]).toContain((await card(id, status)).status);
      expect(s.runs(status)).toHaveLength(2);
      const create = () => d.api("POST", T, task(name).body, { "x-ckanban-run": slug + "/" + id });
      const replies = await Promise.all([create(), create()]);
      expect(replies.map(r => r.status).sort()).toEqual([200, 201]);
      expect(replies[0].data.id).toBe(replies[1].data.id);
      await until(() => s.runs(name).length > 0);
      gate.release();
      expect((await settled(d, slug, id, t => t.outcome === "needs_input")).status).toBe("review");
      await chat(id, "Use the first list.");
      await until(async () => {
        const m = await view(d, slug, id);
        return !m.running && m.status === "in_progress";
      }, 15_000, "main to resume");
      expect(s.runs(status)).toHaveLength(3);
      expect(await tasks(id)).toHaveLength(1);
    } finally {
      gate.release();
      worker.release();
    }
    await complete(id, name);
  }, 75_000);
}

test("Planning can edit, extend tags and start its own main ticket before the first user message", async () => {
  const path = T + "/{ticket}";
  const body = s.set("own", [{ calls: [
    { ...ready, body: { title: "Revised", body: "Updated plan", mode: "auto", addTags: ["met"], status: "ready" } },
  ] }, { calls: [{ ...ready, body: { status: "done" } }] }]);
  const r = await d.api("POST", T, { title: "Original", body, main: true, tags: ["enquiry"], status: "planning" });
  await until(() => s.out("own").length >= 1);
  expect(s.out("own")[0]).toMatchObject({ status: 200, data: { selfMove: "ready", title: "Revised", tags: ["enquiry", "met"] } });
  const t = await settled(d, slug, r.data.id, t => t.status === "done");
  expect(t).toMatchObject({ title: "Revised", body: "Updated plan", mode: "auto", tags: ["enquiry", "met"] });
  expect(s.out("own")[1].data.selfMove).toBe("done");
}, 60_000);

test("a run can stop itself and cancel its pending move", async () => {
  const body = s.set("ownstop", [{ calls: [
    { ...ready, body: { status: "backlog" } },
    { method: "POST", path: T + "/{ticket}/stop", body: {} },
  ] }]);
  const r = await d.api("POST", T, { title: "Stop", body, mode: "auto", status: "ready" });
  const t = await settled(d, slug, r.data.id, t => !!t.runEndedAt);
  expect(s.out("ownstop")[0].data.selfMove).toBe("backlog");
  expect(t).toMatchObject({ outcome: "stopped", status: "review" });
}, 60_000);

// A Done ticket takes up more work: its teammate writes the plan and asks for the start in the same run.
const folder = (id: string) => join(d.home, "profiles", slug, "tickets", id, "outputs");
const plan = (marker: string, target: string) => `${marker}\n## Scope\nScreen changes: yes\n\n## Target design\n${target}`;
const write = (body: string) => ({ ...ready, body: { body } });
async function finished(name: string, steps: Parameters<Scripts["set"]>[1], title = "List UI"): Promise<{ id: string; marker: string }> {
  const marker = s.set(name, steps);
  const r = await d.api("POST", T, { title, main: true, status: "planning", mode: "auto", body: `${marker}\n${design}` });
  await settled(d, slug, r.data.id, t => !!t.runEndedAt);
  expect((await card(r.data.id, "done")).data.status).toBe("done");
  return { id: r.data.id, marker };
}
const worked = (name: string, n: number) => until(() => s.runs(name).length >= n, 20_000, `run ${n} of ${name}`);

test("a chosen mockup in the ticket's own outputs starts the work, also named by its file name alone", async () => {
  const name = "photo";
  const { id, marker } = await finished(name, [{ outputs: { "page-redesign.html": "<main>B</main>" } }]);
  s.set(name, [
    { calls: [write(plan(marker, "Look B, one page (`page-redesign.html` in the outputs folder, picked by Leo).")), ready], text: "It starts as soon as this reply ends." },
    { calls: [{ method: "GET", path: `${T}/{ticket}` }] },
  ]);
  await chat(id, "Go on with the loop");
  await worked(name, 3);
  const t = await settled(d, slug, id);
  expect(s.out(name).map(o => o.status)).toEqual([200, 200, 200]);
  expect(s.out(name)[2].data.status).toBe("in_progress");
  expect(t.error ?? null).toBeNull();
  expect(t.status).not.toBe("planning");
}, 60_000);

test("a Done ticket's own start hears in the same run that the design is missing", async () => {
  const name = "told";
  const { id, marker } = await finished(name, [{}]);
  s.set(name, [{ calls: [write(plan(marker, "/elsewhere/look.html")), ready, write(plan(marker, "Option B")), ready, { ...ready, body: { status: "done" } }] }]);
  await chat(id, "Go on");
  await until(() => s.out(name).length === 5);
  const out = s.out(name);
  expect(out.map(o => o.status)).toEqual([200, 400, 200, 400, 200]);
  expect(out[1].data.error).toContain("isn't a mockup");
  expect(out[3].data.error).toContain("no mockup path");
  // The run leaves the active list before the board applies its own move.
  const t = await settled(d, slug, id, t => t.status === "done");
  expect(t.status).toBe("done");
  expect(t.error ?? null).toBeNull();
  expect(s.runs(name)).toHaveLength(2);
}, 60_000);

for (const from of ["planning", "done"]) {
  test(`Start work pressed in ${from} without a saved design: the teammate settles it and starts, with no error`, async () => {
    const name = `press${from}`;
    const { id, marker } = await finished(name, [{}]);
    await d.api("PATCH", `${T}/${id}`, { body: plan(marker, "To do") });
    if (from === "planning") {
      s.set(name, [{}, {}]);
      await card(id, "planning");
    }
    await settled(d, slug, id);
    const before = s.runs(name).length;
    s.set(name, [{ calls: [ready, write(plan(marker, design.split("\n").slice(1).join("\n"))), ready] }, {}]);
    const r = await d.api("PATCH", `${T}/${id}`, { status: "ready", sawStatus: from });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ status: "planning", running: true });
    await worked(name, before + 2);
    expect(s.runs(name)[before].prompt).toContain("## Target design has no mockup path");
    // Not started before the design was there.
    expect(s.out(name).map(o => o.status)).toEqual([400, 200, 200]);
    const t = await settled(d, slug, id);
    expect(t.status).not.toBe("planning");
    expect(t.error ?? null).toBeNull();
    // One line in the history, so it can be counted later.
    const said: string[] = (await d.api("GET", `${T}/${id}/comments`)).data.map((c: any) => c.text);
    expect(said.filter(x => x.startsWith("Could not start"))).toEqual([expect.stringContaining("no mockup path")]);
  }, 60_000);
}

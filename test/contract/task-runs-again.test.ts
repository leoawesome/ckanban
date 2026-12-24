// Outside-in contract: a task that runs again after its main ticket's plan ended (set to Ready again, or woken by its
// own follow-up) still reports: the main ticket is woken once with the result, and its plan closes again. A main ticket
// in Done or Backlog stays quiet. Runs use the fake Claude's per-ticket scripts (FAKE_SCRIPT_DIR).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { type Step, Scripts, running, scriptDir, settled, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "again";
const T = `/api/profiles/${SLUG}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-again-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Again", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A run of the stand-in takes over 20 s on a busy Mac (many test files at once): these waits only end sooner. */
const BUSY_MS = 60_000;
/** Longer than a plan waits before it wakes its main ticket (3 s), with time for the wake to start. */
const QUIET_MS = 5_000;
/** How many of the main ticket's runs were told `text`. */
const told = (name: string, text: string) => s.runs(name).filter((r) => (r.prompt ?? "").includes(text)).length;
const closed = (id: string, runs: number) => settled(d, SLUG, id, (m) => m.plan?.state === "done" && m.runCount >= runs, BUSY_MS);

/** A main ticket whose only task finished and was reported: its plan is closed. `later`: the task's next runs. */
async function finished(name: string, later: Step[]) {
  const body = s.set(`${name}-task`, [{ status: "done", summary: `${name} first end.` }, ...later]);
  const steps: Step[] = [{ calls: [{ method: "POST", path: T, body: { title: `${name} task`, body, kind: "build" } }], summary: "Started." }];
  while (steps.length < 9) steps.push({ summary: "Read." });
  const main = (await d.api("POST", T, { title: name, body: `Go. ${s.set(name, steps)}`, main: true, mode: "auto", status: "ready" })).data;
  const task = (await until(() => s.out(name)[0], BUSY_MS, "the task to be made")).data;
  const m = await closed(main.id, 2);
  expect(told(name, `${name} first end.`)).toBe(1);
  return { main: main.id as string, task: task.id as string, status: m.status as string, runs: m.runCount as number };
}

const again = async (id: string) => expect((await d.api("PATCH", `${T}/${id}`, { status: "ready" })).status).toBe(200);
const followUp = async (id: string) => {
  expect((await d.api("POST", `${T}/${id}/follow-up`, { after: "1h", note: "Look again" })).status).toBeLessThan(300);
  expect((await d.api("POST", `${T}/${id}/follow-up/now`, {})).status).toBeLessThan(300);
};

describe("a task that runs again after the plan ended", () => {
  for (const [name, start] of [["ready", again], ["follow", followUp]] as const) {
    test.concurrent(`${name}: wakes the main ticket once, with what it left alone, and the plan closes again`, async () => {
      const f = await finished(name, [{ status: "done", summary: `${name} second end.`, ideas: [{ title: "Tidy the list", why: "It shows twice." }] }]);
      await start(f.task);
      await settled(d, SLUG, f.task, (t) => t.runCount === 2 && t.outcome === "done", BUSY_MS);
      await until(() => told(name, `${name} second end.`), BUSY_MS, "the main ticket to be told");
      const m = await closed(f.main, f.runs + 1);
      await pause(QUIET_MS);
      expect(told(name, `${name} second end.`)).toBe(1);
      expect(told(name, "noticed but left alone: 1) Tidy the list: It shows twice.")).toBe(1);
      expect(told(name, `${name} first end.`)).toBe(1);
      const after = await view(d, SLUG, f.main);
      expect(after).toMatchObject({ status: f.status, runCount: f.runs + 1, running: false });
      expect(after.plan).toMatchObject({ state: "done", inbox: [] });
      expect(m.runCount).toBe(f.runs + 1);
    }, 180_000);
  }

  test.concurrent("five follow-ups that each end well all report, and the plan never gets stuck", async () => {
    const f = await finished("often", [1, 2, 3, 4, 5].map((n) => ({ status: "done", summary: `often look ${n}.` })));
    for (let n = 1; n <= 5; n++) {
      await followUp(f.task);
      await until(() => told("often", `often look ${n}.`), BUSY_MS, `look ${n} to be told`);
      expect((await closed(f.main, f.runs + n)).runCount).toBe(f.runs + n);
    }
  }, 300_000);

  for (const status of ["done", "backlog"]) {
    test.concurrent(`a main ticket moved to ${status} stays quiet there`, async () => {
      const name = `quiet-${status}`;
      const gate = s.gate(name);
      const f = await finished(name, [{ status: "done", summary: "Nobody hears.", waitFile: gate.file }]);
      await again(f.task);
      await running(d, SLUG, f.task);
      expect((await d.api("PATCH", `${T}/${f.main}`, { status })).status).toBe(200);
      gate.release();
      await settled(d, SLUG, f.task, (t) => t.runCount === 2 && t.outcome === "done", BUSY_MS);
      await pause(QUIET_MS);
      const m = await view(d, SLUG, f.main);
      expect(m).toMatchObject({ status, runCount: f.runs, running: false });
      expect(m.plan.state).toBe("done");
      expect(told(name, "Nobody hears.")).toBe(0);
    }, 60_000);
  }

  test.concurrent("the main ticket's own AI sets it to Ready again: told once", async () => {
    const f = await finished("byai", [{ status: "done", summary: "byai second end." }]);
    const steps: Step[] = [{ calls: [{ method: "PATCH", path: `${T}/${f.task}`, body: { status: "ready" } }], summary: "Sent it again." }];
    while (steps.length < 5) steps.push({ summary: "Read." });
    s.set("byai", steps);
    expect((await d.api("POST", `${T}/${f.main}/chat`, { text: "Have it look again" })).status).toBeLessThan(300);
    await until(() => told("byai", "byai second end."), 30_000, "the main ticket to be told");
    await closed(f.main, f.runs + 2);
    await pause(QUIET_MS);
    expect(told("byai", "byai second end.")).toBe(1);
    expect((await view(d, SLUG, f.main)).plan.state).toBe("done");
  }, 180_000);

  test.concurrent("a message from the main ticket's own AI: told once", async () => {
    const f = await finished("chat", [{ status: "done", summary: "chat second end." }]);
    const steps: Step[] = [{ calls: [{ method: "POST", path: `${T}/${f.task}/chat`, body: { text: "One more thing" } }], summary: "Asked it." }];
    while (steps.length < 5) steps.push({ summary: "Read." });
    s.set("chat", steps);
    expect((await d.api("POST", `${T}/${f.main}/chat`, { text: "Ask it" })).status).toBeLessThan(300);
    const sent = await until(() => s.out("chat").find((c) => c.path.endsWith("/chat")), BUSY_MS, "the message");
    expect(sent.status).toBeLessThan(300);
    await settled(d, SLUG, f.task, () => s.runs("chat-task").length === 2);
    await until(() => told("chat", "chat second end."), BUSY_MS, "the main ticket to be told");
    await closed(f.main, f.runs + 2);
    await pause(QUIET_MS);
    expect(told("chat", "chat second end.")).toBe(1);
  }, 180_000);
});

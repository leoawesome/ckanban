// Outside-in contract: a board that stops in the middle of removing an AI, or of taking that back, is whole again after the
// next start; a stop after it still lets the work go on; a damaged list loses no AI (contracts/data-files.md ais.json,
// ais-removed/).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { type Ais, read, startAis, write } from "./ais-support";
import { settled } from "./runs";

let a: Ais;
beforeAll(async () => { a = await startAis(); }, 90_000);
afterAll(async () => { await a?.d.stop(); }, 30_000);

test("stopped halfway everything is back, and a finished one goes on with the work", async () => {
  const codex = a.own("codex");
  const reviewer = await a.add("reviewer", "codex");
  // Two tickets at work, one for the teammate that leaves and one for the one that stays.
  let n = 0, one = "", two = "", sessions: string[] = [], index: any;
  const sessionsNow = async () => [(await a.view("one", one)).sessionId, (await a.view("two", two)).sessionId];
  const atWork = async () => {
    n++;
    [one, two] = [await a.onCodex("one", codex, `first${n}`, true), await a.onCodex("two", reviewer, `second${n}`, true)];
    sessions = await sessionsNow();
    index = a.index();
  };
  const whole = async (why: string) => {
    expect([why, a.index()]).toEqual([why, index]);
    expect([why, await a.isRemoved("codex"), a.records("ais-removed"), a.records("teammates-deleted")]).toEqual([why, false, [], []]);
    for (const [slug, id] of [["one", one], ["two", two]]) expect(await settled(a.d, slug, id, (t) => t.outcome === "done")).toMatchObject({ conversationProvider: "codex" });
  };
  const again = async (change: (file: string) => void) => {
    await atWork();
    const r = await a.remove("codex");
    expect([r.status, r.data.error ?? null]).toEqual([200, null]);
    // No chance to end well: as when the power goes.
    a.d.kill("SIGKILL");
    await a.d.exited();
    const file = join(a.d.home, "ais-removed", `${r.data.removed.id}.json`);
    change(file);
    await a.d.respawn();
    return file;
  };
  // Just before its last write, and while it was being taken back. Each goes on in the chat it had.
  await again((f) => write(f, { ...read(f), state: "doing" }));
  await whole("halfway");
  expect(await sessionsNow()).toEqual(sessions);
  await again((f) => write(f, { ...read(f), state: "undoing" }));
  await whole("taken back");
  expect(await sessionsNow()).toEqual(sessions);
  // After the first write, before anything had changed.
  await atWork();
  a.d.kill("SIGKILL");
  await a.d.exited();
  write(join(a.d.home, "ais-removed/2027-01-01-x.json"), {
    id: "2027-01-01-x", at: new Date().toISOString(), state: "doing", ai: "codex", name: "Codex", instead: "claude", board: "one", started: false, busy: [], desks: [],
    agents: [{ id: reviewer, handle: "reviewer", was: { provider: "codex", model: null, effort: null }, now: { provider: "claude", model: null, effort: null } }],
  });
  await a.d.respawn();
  await whole("not begun");
  // Finished before the stop: nothing comes back, and both tickets go on.
  const file = await again(() => {});
  expect(await a.isRemoved("codex")).toBe(true);
  await settled(a.d, "one", one, (t) => t.outcome === "done" && a.s.runs(`first${n}`).length === 1, 40_000);
  await settled(a.d, "two", two, (t) => t.outcome === "done" && a.s.runs(`second${n}`).length === 1, 40_000);
  await until(() => read(file).started === true, 10_000, "it is written down");
  expect((await a.mate(reviewer)).runsOn.ai).toBe("claude");
}, 180_000);

test("a list that can't be read loses no AI and is left alone", async () => {
  a.d.kill();
  await a.d.exited();
  const file = join(a.d.home, "ais.json");
  expect(existsSync(file)).toBe(true);
  writeFileSync(file, "{ broken");
  await a.d.respawn();
  expect((await a.ais()).some((x: any) => x.removed)).toBe(false);
  const r = await a.remove("grok");
  expect([r.status, r.data.error]).toEqual([500, expect.stringContaining("ais.json is damaged")]);
  expect(await Bun.file(file).text()).toBe("{ broken");
}, 60_000);

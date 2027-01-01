// Outside-in contract: what is under way while an AI is removed (contracts/api.md "Removing and adding an AI"): a ticket in
// its first start, a finished one being talked to, two removals in a row, and programs of their own that start Claude.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { type Ais, P, read, startAis } from "./ais-support";
import { startMcp } from "./mcp";
import { settled } from "./runs";

let a: Ais;
beforeAll(async () => { a = await startAis(); }, 90_000);
afterAll(async () => { await a?.d.stop(); }, 30_000);
const started = (id: string) => until(() => read(join(a.d.home, "ais-removed", `${id}.json`)).started === true, 20_000, "the work goes on");

test("a ticket in its first start stops and starts again with the new AI", async () => {
  const path = join(a.d.project, "repo");
  mkdirSync(path);
  writeFileSync(join(path, "a.txt"), "a\n");
  for (const c of [["init", "-q"], ["add", "."], ["commit", "-qm", "a"]]) execFileSync("git", c, { cwd: path });
  await a.ok("POST", "/api/profiles", { name: "Repo", path }, 201);
  // Version history that answers slowly once: the run has picked its AI by then, and has no conversation yet.
  const marker = join(a.d.project, "looking"), slow = join(a.d.project, "slow.sh");
  writeFileSync(slow, `#!/bin/sh\n[ -e '${marker}' ] || { touch '${marker}'; sleep 4; }\nexit 1\n`, { mode: 0o755 });
  execFileSync("git", ["config", "core.fsmonitor", slow], { cwd: path });
  await a.ok("PATCH", P("repo"), { doneCheck: "true" });
  const mate = await a.add("starter", "codex");
  const t = await a.ticket("repo", { title: "First start", body: `x ${a.s.set("first", [{ summary: "Done." }])} RESULT-DONE`, status: "ready", teammate: mate });
  await until(() => Bun.file(marker).exists(), 20_000, "the run has begun");
  expect((await a.view("repo", t.id)).conversationProvider ?? null).toBeNull();
  const r = await a.remove("codex");
  expect([r.status, r.data.error ?? null]).toEqual([200, null]);
  expect(r.data.removed.tickets).toBe(1);
  expect(await settled(a.d, "repo", t.id, (x) => x.outcome === "done", 40_000)).toMatchObject({ conversationProvider: "claude", desk: { who: mate } });
  // An AI of the board may take back what just happened, not bring an AI back later.
  await started(r.data.removed.id);
  const late = await a.d.api("POST", `${P("one")}/ais/undo-remove`, { id: r.data.removed.id }, { "x-ckanban-agent": "x" });
  expect(late.status).toBe(403);
  expect((await a.undo(r.data.removed.id)).status).toBe(200);
}, 120_000);

test("a second removal right after the first: the stopped work still goes on, and only the last one can be undone", async () => {
  const mate = await a.add("walker", "codex");
  const id = await a.onCodex("one", mate, "walks", true);
  const before = a.index();
  const first = await a.remove("codex");
  expect([first.status, (await a.mate(mate)).runsOn.ai]).toEqual([200, "claude"]);
  const between = a.index();
  const second = await a.remove("claude");
  expect([second.status, second.data.error ?? null]).toEqual([200, null]);
  const now = (await a.mate(mate)).runsOn.ai;
  expect(["gemini", "grok"]).toContain(now);
  const old = await a.undo(first.data.removed.id);
  expect([old.status, old.data.error]).toEqual([404, "There is nothing to undo any more."]);
  expect((await a.undo(second.data.removed.id)).status).toBe(200);
  expect([a.index(), before === between]).toEqual([between, false]);
  // Stopped by the first removal, handed on by the second, taken back: it goes on all the same.
  expect(await settled(a.d, "one", id, (x) => x.outcome === "done" && a.s.runs("walks").length >= 1, 60_000)).toMatchObject({ conversationProvider: "claude" });
  expect((await a.addAi("codex")).status).toBe(200);
}, 120_000);

test("publishing a page starts no removed Claude, from a tool either", async () => {
  const r = await a.remove("claude");
  expect([r.status, r.data.error ?? null]).toEqual([200, null]);
  const m = await startMcp(a.d, { cwd: join(a.d.project, "one"), env: { CKANBAN_OUTPUT_DIR: a.d.project } });
  const page = await m.call("publish_artifact", { html: "<html><body>hi</body></html>", title: "Menu" });
  expect(page.text).toContain("Claude was removed from your AIs.");
  await m.close();
  expect((await a.undo(r.data.removed.id)).status).toBe(200);
}, 60_000);

// Outside-in contract: a pull request that turns out merged while the ticket's AI is still answering in Review. The
// reply isn't cut off, "PR merged." is noted once, and the first check after the reply follows its answer (closeOnMerge):
// Done on a yes, Review on a no or when it asks something; without an answer the AI is woken once. A reply that waits for the usage limit to reset stays in Review too. See contracts/api.md (`POST .../check-pr`).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const P = "/api/profiles/forms";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-merge-"));
  s = new Scripts(scriptDir(root));
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir }, stubs: { gh: "#!/bin/sh\necho MERGED\n" } });
  expect((await d.api("POST", "/api/profiles", { name: "Forms", path: d.project, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

for (const [first, reply, column] of [["done", "done", "done"], ["questions", "done", "done"], ["done", "questions", "review"]] as const) {
  test(`merged during a reply (last run ended ${first}, the reply ends ${reply}): the reply finishes, then ${column}`, async () => {
    const name = `${first}-${reply}`;
    const gate = s.gate(name);
    const prUrl = `https://github.com/a/b/pull/${name === "done-done" ? 1 : first === "questions" ? 2 : 3}`;
    const body = s.set(name, [{ status: first, prUrl, summary: "Ready to merge." }, { waitFile: gate.file, status: reply, closeOnMerge: true, summary: "The reply's own words.", text: "The reply's own words." }]);
    const id = (await d.api("POST", `${P}/tickets`, { title: "Column", body, status: "ready", mode: "auto" })).data.id;
    const rest = (n: number) => until(async () => {
      const t = await view(d, "forms", id);
      return s.runs(name).length >= n && !t.running && t.status === "review" ? t : null;
    }, 20_000, `run ${n} at rest`);
    expect((await rest(1)).prUrl).toBe(prUrl);
    expect((await d.api("POST", `${P}/tickets/${id}/chat`, { text: "You can merge it" })).status).toBe(202);
    await until(() => (s.runs(name).length >= 2 ? true : null), 20_000, "the reply to start");

    for (let i = 0; i < 2; i++) {
      const c = await d.api("POST", `${P}/tickets/${id}/check-pr`, {});
      expect(c.data.state).toBe("MERGED");
      expect(await view(d, "forms", id)).toMatchObject({ status: "review", running: true });
    }
    gate.release();
    await rest(2);
    await d.api("POST", `${P}/tickets/${id}/check-pr`, {});
    await d.api("POST", `${P}/tickets/${id}/check-pr`, {});
    expect((await view(d, "forms", id)).status).toBe(column);
    const said = ((await d.api("GET", `${P}/tickets/${id}/comments`)).data as any[]).map((c) => c.text as string);
    expect(said.filter((t) => t === "PR merged.")).toHaveLength(1);
    expect(said.filter((t) => t.startsWith("Run stopped"))).toEqual([]);
    expect(said.join("\n")).toContain("The reply's own words.");
  }, 60_000);
}

test("merged while a reply waits for the usage limit to reset: the wait stays, and the continued reply's end moves it", async () => {
  const body = s.set("limit", [
    { status: "done", prUrl: "https://github.com/a/b/pull/4", summary: "Ready to merge." },
    { mode: "limit", limitResetInS: 3600 },
    { status: "done", closeOnMerge: true, summary: "The column is there.", text: "The column is there." },
  ]);
  const id = (await d.api("POST", `${P}/tickets`, { title: "Column", body, status: "ready", mode: "auto" })).data.id;
  const rest = (outcome: string, n: number) => until(async () => {
    const t = await view(d, "forms", id);
    return s.runs("limit").length >= n && !t.running && t.status === "review" && t.outcome === outcome ? t : null;
  }, 20_000, `run ${n} to end ${outcome}`);
  await rest("done", 1);
  expect((await d.api("POST", `${P}/tickets/${id}/chat`, { text: "Add the column" })).status).toBe(202);
  const { limit } = await rest("limit", 2);
  expect(limit.auto).toBe(true);
  for (let i = 0; i < 2; i++) {
    expect((await d.api("POST", `${P}/tickets/${id}/check-pr`, {})).data.state).toBe("MERGED");
    expect(await view(d, "forms", id)).toMatchObject({ status: "review", outcome: "limit", limit });
  }
  expect((await d.api("POST", `${P}/tickets/${id}/limit`, { action: "continue" })).status).toBeLessThan(300);
  await rest("done", 3);
  await d.api("POST", `${P}/tickets/${id}/check-pr`, {});
  expect((await view(d, "forms", id)).status).toBe("done");
  const said = ((await d.api("GET", `${P}/tickets/${id}/comments`)).data as any[]).map((c) => c.text as string);
  expect(said.filter((t) => t === "PR merged.")).toHaveLength(1);
}, 60_000);

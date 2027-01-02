// Outside-in contract: GET /api/activity, what the Mac menu bar app shows (contracts/api.md, "Activity for the menu
// bar"). A run is "working" while it prints, "stuck" once it has been quiet past the threshold (CKANBAN_STUCK_MS
// shortens it here), gone when it ends; a ticket waiting on the user is "needs_you". Fake Claude per-ticket scripts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, startAgentDaemon as startDaemon } from "./huddle-bots";
import { Scripts, scriptDir, settled } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "activity";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-activity-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, CKANBAN_STUCK_MS: "1500", FAKE_SILENT_MS: "6000" } });
  expect((await d.api("POST", "/api/profiles", { name: "Activity", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const activity = async () => {
  const r = await d.api("GET", "/api/activity");
  expect(r.status).toBe(200);
  return r.data;
};
const row = (a: any, id: string) => a.items.find((i: any) => i.id === id);

describe("GET /api/activity", () => {
  test("nothing going on: empty list, zero counts, the thresholds", async () => {
    const a = await activity();
    expect(a).toMatchObject({ items: [], counts: { needsYou: 0, stuck: 0, working: 0 }, stuckAfterMs: 1500, commandStuckAfterMs: 1500 });
    expect(typeof a.now).toBe("string");
  });

  test("a run is working, then stuck when quiet, then gone; a questions run needs you", async () => {
    const tag = s.set("quiet", [{ mode: "silent", status: "questions", summary: "Which colour?" }]);
    const r = await d.api("POST", `/api/profiles/${SLUG}/tickets`, { title: "Quiet one", body: `Do it. ${tag}`, status: "ready", mode: "auto" });
    expect(r.status).toBe(201);
    const id = r.data.id;

    const working = await until(async () => row(await activity(), id)?.state === "working" && (await activity()), 15_000, "working row");
    expect(row(working, id).who).toMatchObject({ bot: defaultId, name: "pip", ai: "claude" });
    expect(row(working, id)).toMatchObject({ kind: "run", profile: SLUG, profileName: "Activity", title: "Quiet one", reason: null });
    expect(Date.parse(row(working, id).startedAt)).toBeGreaterThan(0);
    expect(Date.parse(row(working, id).lastOutputAt)).toBeGreaterThan(0);
    expect(working.counts.working).toBeGreaterThanOrEqual(1);

    const stuck = await until(async () => row(await activity(), id)?.state === "stuck" && (await activity()), 15_000, "stuck row");
    expect(stuck.counts.stuck).toBe(1);

    await settled(d, SLUG, id, (v) => v.running === false && v.outcome === "needs_input", 30_000);
    const after = await until(async () => row(await activity(), id)?.state === "needs_you" && (await activity()), 15_000, "needs you row");
    expect(row(after, id)).toMatchObject({ kind: "ticket", title: "Quiet one", startedAt: null, lastOutputAt: null });
    expect(typeof row(after, id).since).toBe("string");
    expect(after.items.filter((i: any) => i.id === id)).toHaveLength(1);
    expect(after.counts).toMatchObject({ needsYou: 1, stuck: 0, working: 0 });
  }, 60_000);
});

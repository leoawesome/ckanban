// Outside-in contract: the shape check (`shapeCheck`, `shape` and `shapeChecks` on a ticket). The user switches it on; the
// run's prompt asks for a rough version first; a run that ends with questions and a `shape` in its result line leaves
// the shape on the ticket with the files its change touches; the next run that ends without one clears `shape` but
// keeps the chat's list. Runs can't switch it. See contracts/schemas/ticket.schema.json.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { Scripts, scriptDir, settled } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const SLUG = "shapes";
const T = `/api/profiles/${SLUG}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-shape-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Shapes", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

describe("shape check", () => {
  test("a rough version stops with its shape, and the finish clears it", async () => {
    const script = s.set("rough", [
      { status: "questions", summary: "Rough version ready.", writes: { "src/shape.ts": "export const a = 1;\n" }, shape: { note: " One new file. ", screenshots: ["rough.png", "../x.png"] } },
      { summary: "Finished.", tryIt: "Open it" },
    ]);
    const c = await d.api("POST", T, { title: "Rough", body: `Build it. ${script}`, status: "backlog", mode: "auto" });
    expect(c.status).toBe(201);
    const id = c.data.id;
    const byRun = await d.api("PATCH", `${T}/${id}`, { shapeCheck: true }, { "x-ckanban-run": `${SLUG}/${id}` });
    expect(byRun.status).toBe(403);
    expect((await d.api("PATCH", `${T}/${id}`, { shapeCheck: "yes" })).status).toBe(400);
    const on = await d.api("PATCH", `${T}/${id}`, { shapeCheck: true });
    expect(on.status).toBe(200);
    expect(on.data.shapeCheck).toBe(true);
    // A new ticket is a main ticket; starting it as one session makes it a standalone ticket, where the check applies.
    const go = await d.api("PATCH", `${T}/${id}`, { status: "ready", oneSession: true });
    expect(go.status).toBe(200);
    expect(go.data.main).toBe(false);

    const v = await settled(d, SLUG, id, (x) => x.runCount === 1);
    expect(s.runs("rough")[0].prompt).toContain("Shape check is on for this ticket");
    expect(v.outcome).toBe("needs_input");
    expect(v.shape.note).toBe("One new file.");
    expect(v.shape.screenshots).toEqual(["rough.png"]);
    expect(v.shape.files.map((f: any) => f.path)).toContain("src/shape.ts");
    expect(v.shapeChecks).toHaveLength(1);

    expect((await d.api("POST", `${T}/${id}/chat`, { text: "Shape is right, finish it." })).status).toBe(202);
    const after = await settled(d, SLUG, id, (x) => x.runCount === 2);
    expect(after.shape).toBeNull();
    expect(after.shapeChecks).toHaveLength(1);
  }, 60_000);

  test("a main ticket keeps it off even when switched on", async () => {
    const script = s.set("main", [{ status: "questions", summary: "Plan?", shape: { note: "n" } }]);
    const c = await d.api("POST", T, { title: "Main", body: `Plan it. ${script}`, status: "backlog", mode: "auto" });
    expect(c.data.main).toBe(true);
    expect((await d.api("PATCH", `${T}/${c.data.id}`, { shapeCheck: true })).status).toBe(200);
    expect((await d.api("PATCH", `${T}/${c.data.id}`, { status: "ready" })).status).toBe(200);
    const v = await settled(d, SLUG, c.data.id, (x) => x.runCount === 1);
    expect(s.runs("main")[0].prompt).not.toContain("Shape check is on");
    expect(v.shape ?? null).toBeNull();
  }, 60_000);

  test("off by default: no shape rule and no shape kept", async () => {
    const script = s.set("plain", [{ status: "questions", summary: "Which?", shape: { note: "n" } }]);
    const c = await d.api("POST", T, { title: "Plain", body: `Build it. ${script}`, status: "backlog", mode: "auto" });
    expect((await d.api("PATCH", `${T}/${c.data.id}`, { status: "ready", oneSession: true })).status).toBe(200);
    const v = await settled(d, SLUG, c.data.id, (x) => x.runCount === 1);
    expect(s.runs("plain")[0].prompt).not.toContain("Shape check is on");
    expect(v.shape ?? null).toBeNull();
  }, 60_000);
});

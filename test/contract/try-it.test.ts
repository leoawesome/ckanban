// Outside-in contract: "Try this" (`tryIt` and `tryIts` on a ticket, from the result line's `tryIt`). A run that names
// one thing to try keeps it; a run that changed files and names nothing leaves the warning (empty text); a later run
// that asks a question clears the card's line but keeps the chat's list. Every run of the fake Claude makes an Edit
// call in its folder, so each one counts as having changed files. See contracts/schemas/ticket.schema.json.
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
const SLUG = "tries";
const T = `/api/profiles/${SLUG}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-tryit-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir } });
  expect((await d.api("POST", "/api/profiles", { name: "Tries", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

async function run(title: string, steps: object[]): Promise<any> {
  const r = await d.api("POST", T, { title, body: `Do it. ${s.set(title.toLowerCase().replace(/\W+/g, "-"), steps)}`, status: "ready", mode: "auto" });
  expect(r.status).toBe(201);
  return r.data;
}

describe("try this", () => {
  test("a run that names a thing to try keeps it on the ticket and in its list", async () => {
    const t = await run("Named", [{ summary: "Added dark mode.", tryIt: "  Open Settings and switch on Dark mode " }]);
    const v = await settled(d, SLUG, t.id, (x) => x.runCount === 1);
    expect(v.tryIt.text).toBe("Open Settings and switch on Dark mode");
    expect(typeof v.tryIt.at).toBe("string");
    expect(v.tryIts).toEqual([v.tryIt]);
  });

  test("a run that changed files and named nothing leaves the warning, and a question clears the card's line", async () => {
    const t = await run("Unnamed", [{ summary: "Changed things." }, { status: "questions", summary: "Which colour?" }]);
    const v = await settled(d, SLUG, t.id, (x) => x.runCount === 1);
    expect(v.tryIt.text).toBe("");
    expect(v.tryIts).toHaveLength(1);
    expect((await d.api("POST", `${T}/${t.id}/chat`, { text: "Go on." })).status).toBe(202);
    const after = await settled(d, SLUG, t.id, (x) => x.runCount === 2);
    expect(after.outcome).toBe("needs_input");
    expect(after.tryIt).toBeNull();
    expect(after.tryIts).toHaveLength(1);
  });
});

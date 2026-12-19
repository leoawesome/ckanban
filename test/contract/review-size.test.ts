// Outside-in contract: the review-size warning (contracts/api.md, "Review size"). After a run that may change files
// the board keeps the ticket's whole change on it as `changeSize` (lines added plus removed, lock and generated files
// left out), and the ticket view's `bigChange` is set while that passes the board's `reviewLimit` (default 400,
// 0: off). In a copy with version history and in a plain folder (each run's undo copy against the folder after it).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { Scripts, scriptDir, settled, sh, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
let plain: string;
const SLUG = "size";
const PLAIN = "plain";

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  sh(["git", "init", "-q", "-b", "main"], dir);
  sh(["git", "config", "user.name", "Contract"], dir);
  sh(["git", "config", "user.email", "contract@example.com"], dir);
  if (!existsSync(join(dir, "README.md"))) writeFileSync(join(dir, "README.md"), "# Contract test project\n");
  sh(["git", "add", "-A"], dir);
  sh(["git", "commit", "-q", "-m", "first"], dir);
}

const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join("\n") + "\n";

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-size-"));
  s = new Scripts(scriptDir(root));
  plain = join(root, "plain", "project");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, "notes.txt"), lines(3, "old"));
  d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir }, before: ({ project }) => initRepo(project) });
  expect((await d.api("POST", "/api/profiles", { name: "Size", path: d.project })).status).toBe(201);
  expect((await d.api("POST", "/api/profiles", { name: "Plain", path: plain })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const T = (slug: string) => `/api/profiles/${slug}/tickets`;

async function run(slug: string, name: string, files: Record<string, string>): Promise<any> {
  const tag = s.set(name, [{ files }]);
  const r = await d.api("POST", T(slug), { title: name, body: `Do it. ${tag}`, status: "ready", mode: "auto" });
  expect(r.status).toBe(201);
  return settled(d, slug, r.data.id, (v) => v.status === "review" && !v.running);
}

describe("review size", () => {
  test("the limit is the user's, a whole number from 0", async () => {
    const t = (await d.api("POST", T(SLUG), { title: "Bystander", body: "x", status: "backlog" })).data;
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 1.5 })).status).toBe(400);
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: -1 })).status).toBe(400);
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 20 }, { "x-ckanban-run": `${SLUG}/${t.id}` })).status).toBe(403);
    const ok = await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 20 });
    expect(ok.status).toBe(200);
    expect(ok.data.reviewLimit).toBe(20);
  });

  test("a copy with version history: lines counted, lock files left out, the warning past the limit", async () => {
    const small = await run(SLUG, "Small", { "a.txt": lines(5), "package-lock.json": lines(500) });
    expect(small.changeSize).toMatchObject({ lines: 5, files: 1 });
    expect(small.bigChange).toBeNull();
    const big = await run(SLUG, "Big", { "b.txt": lines(30) });
    expect(big.changeSize).toMatchObject({ lines: 30, files: 1 });
    expect(big.bigChange).toEqual({ lines: 30, files: 1, limit: 20 });
    // Raised past it, then off: the warning follows the limit as it is now.
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 50 })).status).toBe(200);
    expect((await view(d, SLUG, big.id)).bigChange).toBeNull();
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 20 })).status).toBe(200);
    expect((await view(d, SLUG, big.id)).bigChange).toMatchObject({ lines: 30 });
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 0 })).status).toBe(200);
    expect((await view(d, SLUG, big.id)).bigChange).toBeNull();
    expect((await d.api("PATCH", `/api/profiles/${SLUG}`, { reviewLimit: 20 })).status).toBe(200);
  }, 60_000);

  test("a plain folder: each run's change against its undo copy, a changed line counts twice", async () => {
    expect((await d.api("PATCH", `/api/profiles/${PLAIN}`, { reviewLimit: 10 })).status).toBe(200);
    const v = await run(PLAIN, "Plain", { "notes.txt": `${lines(2, "old")}new 0\n`, "new.txt": lines(12) });
    expect(v.changeSize).toMatchObject({ lines: 2 + 12, files: 2 });
    expect(v.bigChange).toEqual({ lines: 14, files: 2, limit: 10 });
  }, 60_000);
});

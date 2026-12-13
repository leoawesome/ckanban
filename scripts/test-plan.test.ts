import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { CONTRACT_SMOKE, RUST_AREAS, changedFiles, codeKey, fixtureUsers, helperUsers, passedAt, recordPass, relatedBase, relatedPlan } from "./test-plan";

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
async function run(cmd: string[], cwd: string): Promise<{ stdout: string }> {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
  return { stdout: r.stdout.toString() };
}
/** A git repo on main with one commit. */
async function makeRepo(): Promise<string> {
  const dir = tempDir("ck-plan-repo-");
  await run(["git", "init", "-q", "-b", "main"], dir);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) await run(["git", "config", k!, v!], dir);
  writeFileSync(join(dir, "README.md"), "x\n");
  await run(["git", "add", "."], dir);
  await run(["git", "commit", "-qm", "init"], dir);
  return dir;
}

test("the code fingerprint follows code changes, new files included, and ignores docs and timings", async () => {
  const dir = await makeRepo();
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
  const k1 = codeKey(dir)!;
  expect(k1).toBeTruthy();
  expect(codeKey(dir)).toBe(k1);

  // Docs and the timings file don't change it.
  writeFileSync(join(dir, "README.md"), "edited\n");
  writeFileSync(join(dir, "notes.md"), "new doc\n");
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test/timings.json"), "{}\n");
  expect(codeKey(dir)).toBe(k1);

  // An edit or a new code file does, committed or not.
  writeFileSync(join(dir, "src/a.ts"), "export const a = 2;\n");
  const k2 = codeKey(dir)!;
  expect(k2).not.toBe(k1);
  writeFileSync(join(dir, "src/b.ts"), "export const b = 1;\n");
  const k3 = codeKey(dir)!;
  expect(k3).not.toBe(k2);
  await run(["git", "add", "."], dir);
  await run(["git", "commit", "-qm", "two"], dir);
  expect(codeKey(dir)).toBe(k3);
});

test("working out the fingerprint leaves what is staged alone", async () => {
  const dir = await makeRepo();
  writeFileSync(join(dir, "x.ts"), "1\n");
  codeKey(dir);
  expect((await run(["git", "status", "--porcelain"], dir)).stdout).toContain("?? x.ts");
});

test("a folder without version history has no fingerprint, so nothing is skipped", () => {
  const dir = tempDir("ck-plain-");
  writeFileSync(join(dir, "a.ts"), "1\n");
  expect(codeKey(dir)).toBeNull();
});

test("a recorded pass is found again, and passes older than a week are forgotten", () => {
  const dir = tempDir("ck-passed-");
  expect(passedAt("k1", dir)).toBeNull();
  recordPass("old", dir);
  const weekAgo = (Date.now() - 8 * 86_400_000) / 1000;
  utimesSync(join(dir, "old"), weekAgo, weekAgo);
  recordPass("k1", dir);
  expect(passedAt("k1", dir)).toBeGreaterThan(Date.now() - 60_000);
  expect(existsSync(join(dir, "old"))).toBe(false);
});

test("changed files count the branch's commits since main plus uncommitted and new files", async () => {
  const dir = await makeRepo();
  await run(["git", "checkout", "-qb", "ticket"], dir);
  writeFileSync(join(dir, "committed.ts"), "1\n");
  await run(["git", "add", "."], dir);
  await run(["git", "commit", "-qm", "c"], dir);
  writeFileSync(join(dir, "README.md"), "edited\n");
  writeFileSync(join(dir, "new.ts"), "1\n");
  const base = relatedBase(dir)!;
  expect(base).toBe((await run(["git", "rev-parse", "main"], dir)).stdout.trim());
  expect(changedFiles(dir, base)).toEqual(["README.md", "committed.ts", "new.ts"]);
});

test("--related runs everything when shared setup changes, and contract tests picked for the Rust server change", () => {
  expect(relatedPlan(["web/src/app/App.tsx"])).toEqual({ full: false, extra: [], why: [] });
  expect(relatedPlan(["web/src/app/App.tsx", "package.json"])).toEqual({ full: true, reason: "package.json" });
  expect(relatedPlan(["test/preload.ts"]).full).toBe(true);
  expect(relatedPlan(["scripts/build-rust.sh"]).full).toBe(true);
  expect(relatedPlan(["rust/README.md"])).toEqual({ full: false, extra: [], why: [] });
});

const CONTRACT_TESTS = (() => {
  const plan = relatedPlan(["rust/board/src/lib.rs"]);
  if (plan.full) throw new Error("a Rust change should not run the whole suite");
  return plan.extra;
})();

test("a quickchat-only Rust change runs the quickchat contract tests plus the smoke set", () => {
  const plan = relatedPlan(["rust/board/crates/runloop/src/quickchat/text.rs"]);
  expect(plan.full).toBe(false);
  if (plan.full) return;
  const quick = CONTRACT_TESTS.filter((t) => t.startsWith("test/contract/quickchat"));
  expect(quick.length).toBeGreaterThan(0);
  expect(plan.extra).toEqual([...new Set([...quick, ...CONTRACT_SMOKE])].sort());
  expect(plan.extra).not.toContain("test/contract/tickets.test.ts");
  expect(plan.why).toEqual([expect.stringContaining("rust/board/crates/runloop/src/quickchat/text.rs: rust/board/crates/runloop/src/quickchat/ -> quickchat*")]);
});

test("an unmapped or shared Rust file, or a contract helper, runs every contract test", () => {
  for (const f of ["rust/board/src/lib.rs", "rust/board/crates/runloop/src/lib.rs", "rust/board/crates/base/src/api.rs", "rust/board/crates/base/Cargo.toml", "rust/board/crates/runloop/src/runloop/mod.rs", "rust/src/main.rs", "rust/core/src/lib.rs", "rust/Cargo.lock", "rust/board/Cargo.toml", "rust/build.rs", "test/contract/daemon.ts"]) {
    // Paired with a mapped area, so the shared file is what widens the run.
    const plan = relatedPlan(["rust/board/crates/runloop/src/quickchat/text.rs", f]);
    expect(plan.full).toBe(false);
    if (plan.full) continue;
    expect(plan.extra).toEqual(CONTRACT_TESTS);
    expect(plan.why.join("\n")).toContain(`${f}: `);
    expect(plan.why.join("\n")).toMatch(/running all contract tests/);
  }
  expect(CONTRACT_TESTS).toContain("test/contract/tickets.test.ts");
  expect(CONTRACT_TESTS.every((f) => f.startsWith("test/contract/") && f.endsWith(".test.ts"))).toBe(true);
  const unmapped = relatedPlan(["rust/board/crates/runloop/src/runloop/mod.rs"]);
  expect(unmapped).toEqual({ full: false, extra: CONTRACT_TESTS, why: ["rust/board/crates/runloop/src/runloop/mod.rs: unmapped, running all contract tests"] });
});

test("every Rust area and the smoke set name contract tests that exist", () => {
  for (const t of CONTRACT_SMOKE) expect(CONTRACT_TESTS).toContain(t);
  for (const [area, prefixes] of RUST_AREAS) {
    expect(area.startsWith("rust/")).toBe(true);
    for (const p of prefixes) expect([area, CONTRACT_TESTS.some((t) => t.startsWith(`test/contract/${p}`))]).toEqual([area, true]);
  }
});

test("--related runs the tests that use a changed fixture, directly or through a helper in test/", () => {
  const files = new Map([
    ["test/fixtures/fake-claude.ts", `import { ctx } from "./fake-claude-context";`],
    ["test/fixtures/fake-claude-context.ts", "export const ctx = 1;"],
    ["test/support/board-env.ts", `export const FAKE = join(import.meta.dir, "..", "fixtures", "fake-claude.ts");`],
    ["test/contract/daemon.ts", `const FAKE = join(REPO, "test", "fixtures", "fake-claude.ts");`],
    ["src/board/a.test.ts", `import { FAKE } from "../../test/support/board-env";`],
    ["test/contract/b.test.ts", `import { start } from "./daemon";`],
    ["test/integration/c.test.ts", `import { x } from "../../src/cli/daemon";`],
    ["src/chat/d.test.ts", `readFileSync(join(dir, "fixtures", "context", "x.txt"))`],
    ["src/other.test.ts", `const y = 2;`],
  ]);
  expect(fixtureUsers(["fake-claude.ts"], files)).toEqual(["src/board/a.test.ts", "test/contract/b.test.ts"]);
  // A fixture another fixture imports reaches that fixture's users too; a folder fixture is named as a path part.
  expect(fixtureUsers(["fake-claude-context.ts"], files)).toEqual(["src/board/a.test.ts", "test/contract/b.test.ts"]);
  expect(fixtureUsers(["context"], files)).toEqual(["src/chat/d.test.ts"]);
  expect(fixtureUsers([], files)).toEqual([]);
  // In this repo: a change to the fake claude runs its users, not the whole suite.
  const plan = relatedPlan(["test/fixtures/fake-claude.ts"]);
  expect(plan.full).toBe(false);
  if (!plan.full) expect(plan.extra).toContain("test/contract/runs-life.test.ts");
});

test("a narrow contract helper runs only its importer tests plus the smoke set; a start-up helper still runs everything", () => {
  const files = new Map([
    ["test/contract/daemon.ts", `export const start = 1;`],
    ["test/contract/narrow.ts", `export const n = 1;`],
    ["test/contract/wrapper.ts", `import { n } from "./narrow";`],
    ["test/contract/by-path.ts", `process.exit(0);`],
    ["test/contract/startup-dep.ts", `export const s = 1;`],
    ["test/contract/daemon-dep-user.ts", `export const d = 1;`],
    ["test/contract/orphan.ts", `export const o = 1;`],
    ["test/contract/a.test.ts", `import { start } from "./daemon"; import { n } from "./narrow";`],
    ["test/contract/b.test.ts", `import { start } from "./daemon"; import { w } from "./wrapper";`],
    ["test/contract/c.test.ts", `import { start } from "./daemon"; const P = join(import.meta.dir, "by-path.ts");`],
    ["test/contract/d.test.ts", `import { start } from "./daemon";`],
    ["test/other/e.test.ts", `import { n } from "./narrow";`],
    ["scripts/test-server.ts", `const x = "test/contract/setup-only.ts";`],
    ["test/contract/setup-only.ts", `export const z = 1;`],
  ]);
  files.set("test/contract/daemon.ts", `import { s } from "./startup-dep";`);
  // Directly or through another helper; "./narrow" from another folder is a different file.
  expect(helperUsers("test/contract/narrow.ts", files)).toEqual({ tests: ["test/contract/a.test.ts", "test/contract/b.test.ts"], via: ["test/contract/wrapper.ts"] });
  expect(helperUsers("test/contract/by-path.ts", files)).toEqual({ tests: ["test/contract/c.test.ts"], via: [] });
  expect(helperUsers("test/contract/daemon.ts", files)).toEqual({ all: expect.stringContaining("start-up helper") });
  expect(helperUsers("test/contract/startup-dep.ts", files)).toEqual({ all: expect.stringContaining("used by test/contract/daemon.ts") });
  expect(helperUsers("test/contract/setup-only.ts", files)).toEqual({ all: expect.stringContaining("scripts/test-server.ts") });
  expect(helperUsers("test/contract/orphan.ts", files)).toEqual({ all: expect.stringContaining("importers not worked out") });
  expect(helperUsers("test/contract/gone.ts", files)).toEqual({ all: expect.stringContaining("not found") });

  // In this repo: user-browser.ts runs its importers and the smoke set, not all contract tests, and says why.
  const plan = relatedPlan(["test/contract/user-browser.ts"]);
  expect(plan.full).toBe(false);
  if (plan.full) return;
  const importers = CONTRACT_TESTS.filter((t) => /["']\.\/user-browser(\.ts)?["']/.test(readFileSync(t, "utf8")));
  expect(importers.length).toBeGreaterThan(0);
  expect(plan.extra).toEqual([...new Set([...importers, ...CONTRACT_SMOKE])].sort());
  expect(plan.extra.length).toBeLessThan(CONTRACT_TESTS.length);
  expect(plan.why).toEqual([expect.stringMatching(/^test\/contract\/user-browser\.ts: contract test helper -> its \d+ importer test file\(s\) \+ smoke$/)]);
  // A helper every test uses through daemon.ts still runs everything.
  const daemon = relatedPlan(["test/contract/daemon.ts"]);
  expect(daemon).toEqual({ full: false, extra: CONTRACT_TESTS, why: [expect.stringContaining("running all contract tests")] });
});

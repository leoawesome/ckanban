import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { rustPackages, sourceFiles, CONTRACT_SMOKE, RUST_AREAS, changedFiles, codeKey, fixtureUsers, helperUsers, passedAt, recordPass, relatedBase, relatedPlan } from "./test-plan";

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

test("shared setup uses a small server and UI sample", () => {
  for (const f of ["package.json", "test/preload.ts", "scripts/build-rust.sh"]) {
    const plan = relatedPlan(["web/src/app/App.tsx", f]);
    expect(plan.extra).toEqual([...CONTRACT_SMOKE, "scripts/style-scale.test.ts", "web/src/app/keynav.test.ts"].sort());
  }
  expect(relatedPlan(["rust/README.md"]).extra).toEqual([]);
});

const CONTRACT_TESTS = [...sourceFiles(process.cwd()).keys()].filter(f => f.startsWith("test/contract/") && /\.test\.tsx?$/.test(f)).sort();

test("a quickchat-only Rust change runs the quickchat contract tests plus the smoke set", () => {
  const plan = relatedPlan(["rust/board/crates/runloop/src/quickchat/text.rs"]);
  const quick = CONTRACT_TESTS.filter((t) => t.startsWith("test/contract/quickchat"));
  expect(quick.length).toBeGreaterThan(0);
  expect(plan.extra).toEqual([...new Set([...quick, ...CONTRACT_SMOKE])].sort());
  expect(plan.extra).not.toContain("test/contract/tickets.test.ts");
  expect(plan.why).toEqual([expect.stringContaining("rust/board/crates/runloop/src/quickchat/text.rs: rust/board/crates/runloop/src/quickchat/ -> quickchat*")]);
});

test("an unmapped or shared Rust file, or a contract helper, keeps mapped tests and smoke checks", () => {
  for (const f of ["rust/board/src/lib.rs", "rust/board/crates/runloop/src/lib.rs", "rust/board/crates/base/src/api.rs", "rust/board/crates/base/Cargo.toml", "rust/board/crates/runloop/src/runloop/mod.rs", "rust/src/main.rs", "rust/core/src/lib.rs", "rust/Cargo.lock", "rust/board/Cargo.toml", "rust/build.rs", "test/contract/daemon.ts"]) {
    const plan = relatedPlan(["rust/board/crates/runloop/src/quickchat/text.rs", f]);
    expect(plan.extra).toEqual(relatedPlan(["rust/board/crates/runloop/src/quickchat/text.rs"]).extra);
    expect(plan.why.join("\n")).toContain(`${f}: `);
    expect(plan.why.join("\n")).toMatch(/smoke/);
  }
  expect(CONTRACT_TESTS).toContain("test/contract/tickets.test.ts");
  expect(CONTRACT_TESTS.every((f) => f.startsWith("test/contract/") && f.endsWith(".test.ts"))).toBe(true);
  const unmapped = relatedPlan(["rust/board/crates/runloop/src/runloop/mod.rs"]);
  expect(unmapped.extra).toEqual([...CONTRACT_SMOKE].sort());
});

test("every Rust area and the smoke set name contract tests that exist", () => {
  for (const t of CONTRACT_SMOKE) expect(CONTRACT_TESTS).toContain(t);
  for (const [area, prefixes] of RUST_AREAS) {
    expect(area.startsWith("rust/")).toBe(true);
    for (const p of prefixes) expect([area, CONTRACT_TESTS.some((t) => t.startsWith(`test/contract/${p}`))]).toEqual([area, true]);
  }
});

test("a change to the browser window runs its test in a real Chrome; other web changes don't", () => {
  expect(relatedPlan(["web/src/features/webview/webTalk.ts"]).extra).toEqual(["test/contract/web-tab-window.test.ts"]);
  expect(relatedPlan(["web/src/features/webview/README.md"]).extra).toEqual([]);
  expect(relatedPlan(["web/src/features/files/mockParts.ts"]).extra).toEqual([]);
});

test("--related runs the tests that use a changed fixture, directly or through a helper in test/", () => {
  const files = new Map([
    ["test/fixtures/fake-claude.ts", `import { ctx } from "./fake-claude-context";`],
    ["test/fixtures/fake-claude-context.ts", "export const ctx = 1;"],
    ["test/support/board-env.ts", `export const FAKE = join(import.meta.dir, "..", "fixtures", "fake-claude.ts");`],
    ["test/contract/daemon.ts", `const FAKE = join(REPO, "test", "fixtures", "fake-claude.ts");`],
    ["src/board/a.test.ts", `import { FAKE } from "../../test/support/board-env";`],
    ["test/contract/b.test.ts", `import { start, FAKE_CLAUDE } from "./daemon";`],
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
  expect(plan.extra).toContain("test/contract/runs-life.test.ts");
});

test("a narrow contract helper runs only its importer tests plus the smoke set; a start-up helper gets smoke coverage", async () => {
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
  // Independently follow relative imports, including type imports and helpers used by other helpers.
  const users = new Map<string, string[]>();
  for await (const file of new Bun.Glob("test/{contract,fixtures}/*.{ts,tsx}").scan(".")) {
    const source = await Bun.file(file).text();
    for (const [, path] of source.matchAll(/\bfrom\s+["'](\.[^"']+)["']/g)) {
      const dependency = join(dirname(file), path).replace(/\.tsx?$/, "");
      const list = users.get(dependency) ?? [];
      list.push(file);
      users.set(dependency, list);
    }
  }
  const root = "test/contract/user-browser.ts";
  const helpers = new Set([root]);
  const importers = new Set<string>();
  // Set iteration also visits newly added helpers, once each.
  for (const helper of helpers) {
    for (const file of users.get(helper.replace(/\.tsx?$/, "")) ?? []) {
      if (/\.test\.tsx?$/.test(file)) importers.add(file);
      else helpers.add(file);
    }
  }
  helpers.delete(root);
  expect(importers.size).toBeGreaterThan(0);
  expect(plan.extra).toEqual([...new Set([...importers, ...CONTRACT_SMOKE])].sort());
  expect(plan.extra.length).toBeLessThan(CONTRACT_TESTS.length);
  expect(plan.why).toEqual([`${root}: contract test helper -> its ${importers.size} importer test file(s) (via ${[...helpers].sort().join(", ")}) + smoke`]);
  // A helper every test uses through daemon.ts gets smoke coverage.
  const daemon = relatedPlan(["test/contract/daemon.ts"]);
  expect(daemon).toEqual({ extra: [...CONTRACT_SMOKE].sort(), why: [expect.stringContaining("smoke")] });
});

test("Rust tests stay in the packages that changed", () => {
  expect(rustPackages(["web/src/app/App.tsx"])).toEqual([]);
  expect(rustPackages(["rust/board/crates/prompts/src/prompts/main_role.rs", "rust/board/tests/fixtures/prompts.json", "rust/src/main.rs"])).toEqual(["ckanban-board-prompts", "ckanban-rs"]);
});

test("a changed contract test still runs alongside a shared helper", () => {
  expect(relatedPlan(["test/contract/daemon.ts", "test/contract/tickets.test.ts"]).extra)
    .toEqual([...CONTRACT_SMOKE, "test/contract/tickets.test.ts"].sort());
});

test("a shared fake exercises startup and runs without pulling in every daemon importer", () => {
  const { extra } = relatedPlan(["test/fixtures/fake-claude.ts"]);
  for (const file of [...CONTRACT_SMOKE, "test/contract/runs-life.test.ts"]) expect(extra).toContain(file);
  expect(extra).not.toContain("test/contract/board-cards.test.ts");
});

test("UI edits include the style checks that read files by path", () => {
  for (const file of ["web/src/app/styles.css", "web/src/app/App.tsx"]) {
    expect(relatedPlan([file]).extra).toContain("scripts/style-scale.test.ts");
  }
});

test("daemon fixtures follow assistant controls through helpers, including Grok using agy", () => {
  const files = new Map([
    ["test/fixtures/fake-agy.ts", 'import "./protocol";'],
    ["test/contract/daemon.ts", 'const bin = "fake-agy.ts"; const log = env.FAKE_GROK_LOG;'],
    ["test/contract/turn.ts", 'import { start } from "./daemon"; export const turn = () => start().env.FAKE_GROK_LOG;'],
    ["test/contract/chat.test.ts", 'import { turn } from "./turn";'],
    ["test/contract/auth.test.ts", 'import { start } from "./daemon"; start().env.FAKE_AGY_STATE;'],
    ["test/contract/other.test.ts", 'import { start } from "./daemon"; start().env.FAKE_CODEX_LOG;'],
  ]);
  expect(fixtureUsers(["protocol.ts"], files)).toEqual(["test/contract/auth.test.ts", "test/contract/chat.test.ts"]);
});

for (const [fake, users, excluded, crates] of [
  ["claude", ["quickchat", "quickchat-ais", "quickchat-boxes", "runs-control", "huddle", "board-items", "tickets"], "quickchat-browser-turns", ["base", "runloop"]],
  ["codex", ["quickchat-ais", "quickchat-browser-turns", "ask-ticket", "desk-moments", "huddle-meeting", "mcp", "teammates-delete"], "acp-send-now", ["ais"]],
  ["agy", ["acp-send-now", "acp-stop-queue", "chat-guest", "desk-moments", "chat-rewind-ais"], "quickchat-ais", ["ais"]],
] as const) {
  test(`fake ${fake} selects indirect contract users and skips unrelated daemon users`, () => {
    const { extra } = relatedPlan([`test/fixtures/fake-${fake}.ts`]);
    for (const name of users) expect(extra).toContain(`test/contract/${name}.test.ts`);
    for (const name of [excluded, "board-cards", "quickchat-read", "automations"]) expect(extra).not.toContain(`test/contract/${name}.test.ts`);
  });
  test(`fake ${fake} selects Rust tests that launch it by path`, () => {
    expect(rustPackages([`test/fixtures/fake-${fake}.ts`])).toEqual(crates.map(name => `ckanban-board-${name}`));
  });
}

test("prompt rules select board parity alongside the server smoke checks", () => {
  const rules = "rust/board/crates/prompts/src/prompts/rules.rs";
  expect(relatedPlan([rules]).extra).toEqual([...CONTRACT_SMOKE, "test/contract/board-parity.test.ts"].sort());
});

test("a change to how tickets are written selects the recorded ticket writes", () => {
  for (const file of ["writer.rs", "routes.rs"]) {
    const { extra } = relatedPlan([`rust/board/crates/data/src/tickets/${file}`]);
    for (const name of ["board-writes", "board-family-writes", "tickets"]) expect(extra).toContain(`test/contract/${name}.test.ts`);
  }
});

test.each([
  ["board-parity", "board-parity"],
  ["board-family-writes", "board-family-writes"],
  ["board-reads", "board-reads"],
  ["board-writes", "board-writes"],
  ["mcp-parity", "mcp-parity"],
  ["chat", "chat-golden"],
  ["launches", "launch-golden"],
])("recorded answers in %s.json select only their owning contract", (name, owner) => {
  expect(relatedPlan([`test/contract/golden/${name}.json`]).extra).toEqual([`test/contract/${owner}.test.ts`]);
});

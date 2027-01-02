import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failureReader } from "./test-groups";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const PASSES = `import { test } from "bun:test";\nimport { writeFileSync } from "node:fs";\ntest("starts", () => writeFileSync("contract-ran", ""));\n`;
const FAILS = `import { expect, test } from "bun:test";\nimport { gap } from "./gap";\ntest("the gap is right", () => expect(gap).toBe(1));\n`;

/**
 * The project in miniature, with a change that picks all three groups: a Rust package (a fake cargo in a home folder of
 * its own), a page test linked to the changed file, and the server contract tests.
 */
function project(o: { cargo?: string; page?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ck-test-groups-"));
  dirs.push(dir);
  const put = (file: string, text: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  mkdirSync(join(dir, "scripts"));
  for (const f of ["test.ts", "test-plan.ts", "test-server.ts", "test-groups.ts"]) copyFileSync(join(import.meta.dir, f), join(dir, "scripts", f));
  put("test/fixtures/trial-page.ts", readFileSync(join(import.meta.dir, "../test/fixtures/trial-page.ts"), "utf8"));
  put("package.json", "{}\n");
  put(".gitignore", "home/\nnode_modules/\ncontract-ran\n");
  put("rust/Cargo.toml", `[package]\nname = "ckanban-rs"\n`);
  put("rust/src/main.rs", "// v1\n");
  put("web/src/gap.ts", "export const gap = 1;\n");
  put("web/src/gap.test.ts", FAILS);
  for (const n of ["board-start", "system", "board-reads"]) put(`test/contract/${n}.test.ts`, PASSES);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "start");
  put("rust/src/main.rs", "// v2\n");
  put("web/src/gap.ts", o.page ?? "export const gap = 2;\n");
  const cargo = join(dir, "home/.cargo/bin/cargo");
  put("home/.cargo/bin/cargo", `#!/bin/sh\n${o.cargo ?? `echo "test limits::resets ... FAILED"; exit 101`}\n`);
  chmodSync(cargo, 0o755);
  const env: Record<string, string | undefined> = {
    ...process.env, HOME: join(dir, "home"), CARGO: cargo, CKANBAN_TEST_BIN_CACHE: join(dir, "home/bin-cache"), CKANBAN_TEST_BUILD_SEED: join(dir, "home/seed"),
    CKANBAN_TEST_WORKERS: "2", CKANBAN_TEST_NO_RUST_BUILD: "1",
  };
  for (const k of ["CI", "GITHUB_ACTIONS", "CKANBAN_TEST_BASE", "CKANBAN_TEST_RELEASE", "CKANBAN_CONTRACT_DAEMON", "CKANBAN_CONTRACT_CLI"]) delete env[k];
  return { dir, env, start: (more: Record<string, string> = {}) => Bun.spawn([process.execPath, "scripts/test.ts"], { cwd: dir, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" }) };
}
async function finish(p: ReturnType<ReturnType<typeof project>["start"]>) {
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, text: out + err, summary: out.slice(out.indexOf("Test groups:")) };
}

test("every group runs when earlier ones fail, and the last lines name what failed", async () => {
  const p = project();
  const { code, summary } = await finish(p.start());
  expect(code).toBe(101);
  expect(existsSync(join(p.dir, "contract-ran"))).toBe(true);
  expect(summary).toBe([
    "Test groups:",
    "  failed   Rust packages: ckanban-rs",
    "             limits::resets",
    "  failed   Tests linked to the changed files",
    "             web/src/gap.test.ts: the gap is right",
    "  passed   Tests picked by area (3 files)",
    "",
  ].join("\n"));
}, 30_000);

test("a run where every group passes ends as passed", async () => {
  const { code, summary } = await finish(project({ cargo: "exit 0", page: "export const gap = 1; // same\n" }).start());
  expect(code).toBe(0);
  expect(summary).not.toMatch(/failed|not run/);
  expect(summary.match(/ {2}passed /g)).toHaveLength(3);
}, 30_000);

test("when the server doesn't build, its tests say not run and why, and the other groups still run", async () => {
  const p = project({ cargo: `[ "$1" = build ] && exit 7; exit 0` });
  const { code, summary } = await finish(p.start({ CKANBAN_TEST_NO_RUST_BUILD: "" }));
  expect(code).not.toBe(0);
  expect(existsSync(join(p.dir, "contract-ran"))).toBe(false);
  expect(summary).toMatch(/failed {3}Rust server build/);
  expect(summary).toMatch(/passed {3}Rust packages: ckanban-rs/);
  expect(summary).toContain("web/src/gap.test.ts: the gap is right");
  expect(summary).toMatch(/not run {2}Server contract tests \(3 files\): the Rust server didn't build/);
}, 30_000);

test("stopping it stops the running group and starts no other", async () => {
  const p = project({ cargo: `echo up > "$HOME/up"; exec sleep 60` });
  const run = p.start();
  for (let i = 0; i < 500 && !existsSync(join(p.dir, "home/up")); i++) await Bun.sleep(20);
  const t0 = Date.now();
  run.kill("SIGINT");
  const { code, text } = await finish(run);
  expect(code).toBe(130);
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(existsSync(join(p.dir, "contract-ran"))).toBe(false);
  expect(text).not.toContain("gap.test.ts");
}, 30_000);

test("failed names come from bun's and cargo's own lines, with colours, load errors and CI's groups", () => {
  const read = failureReader();
  for (const line of [
    "::group::web/a.test.ts:", "(pass) fine [1ms]", "\x1b[31m(fail)\x1b[0m area > breaks [12.50ms]", "(fail) area > breaks [12.50ms]",
    "web/b.test.tsx:", "# Unhandled error between tests",
    "test runs::ok ... ok", "test runs::stops ... FAILED", "test src/lib.rs - f (line 3) ... FAILED",
  ]) read.line(line);
  expect(read.names()).toEqual(["web/a.test.ts: area > breaks", "web/b.test.tsx: didn't load", "runs::stops", "src/lib.rs - f (line 3)"]);
});

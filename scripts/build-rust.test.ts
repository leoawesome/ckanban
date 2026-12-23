// The clean-up at the end of scripts/build-rust.sh: old quick-build output (rust/target/debug) goes, everything else
// stays. Runs the real script with a fake cargo in a temporary folder.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    Bun.spawnSync(["chmod", "-R", "u+rwx", d]);
    rmSync(d, { recursive: true, force: true });
  }
});

/** A project in miniature whose rust/target holds debug, release and local, all last written in 2025. */
function project(kind: "main" | "copy" = "main") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-build-rust-")));
  dirs.push(dir);
  if (kind === "main") mkdirSync(join(dir, ".git"));
  else writeFileSync(join(dir, ".git"), "gitdir: /nowhere/.git/worktrees/x\n");
  mkdirSync(join(dir, "scripts"));
  copyFileSync(join(import.meta.dir, "build-rust.sh"), join(dir, "scripts", "build-rust.sh"));
  const target = join(dir, "rust", "target");
  for (const d of ["debug/deps", "debug/build/serde/h1", "release/deps", "local/deps"]) mkdirSync(join(target, d), { recursive: true });
  for (const f of ["debug/deps/a.rlib", "debug/build/serde/h1/out", "debug/ckanban-rs", "release/deps/old", "local/deps/old"]) writeFileSync(join(target, f), "x");
  for (const f of [".cargo-lock", ".cargo-build-lock", ".cargo-artifact-lock"]) writeFileSync(join(target, "debug", f), "");
  const cargo = join(dir, "fake-cargo");
  writeFileSync(cargo, `#!/bin/sh\n[ -z "$FAKE_FAIL" ] || exit 7\nout=local; [ "$2" = --release ] && out=release\necho built > target/$out/ckanban-rs\n`);
  chmodSync(cargo, 0o755);
  age(target);
  const build = (args: string[] = [], env: Record<string, string> = {}) => {
    const r = Bun.spawnSync(["/bin/bash", "scripts/build-rust.sh", ...args], {
      cwd: dir,
      env: { ...process.env, CARGO: cargo, CKANBAN_SIGN: "0", CKANBAN_FULL_BUILD: "0", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  return { dir, target, debug: join(target, "debug"), build };
}
/** Makes everything under `path` look written in January 2025. */
function age(path: string) {
  const r = Bun.spawnSync(["/usr/bin/find", path, "-exec", "touch", "-t", "202501010000", "{}", "+"]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}
const LOCKS = [".cargo-artifact-lock", ".cargo-build-lock", ".cargo-lock"];
const kept = (p: ReturnType<typeof project>) => existsSync(join(p.debug, "deps/a.rlib")) && existsSync(join(p.debug, "build/serde/h1/out"));

test("an old debug folder is emptied with one line; release and local stay", () => {
  const p = project();
  const r = p.build();
  expect(r.code).toBe(0);
  expect(readdirSync(p.debug).sort()).toEqual(LOCKS);
  expect(r.out.match(/removed old quick-build output.*freed \d+ MB/g)).toHaveLength(1);
  for (const f of ["release/deps/old", "local/deps/old", "release/ckanban-rs", "local/ckanban-rs"]) expect(existsSync(join(p.target, f))).toBe(true);
  // Nothing left to remove: the next build says nothing, also once the emptied folder is old itself.
  age(p.debug);
  expect(p.build().out).not.toContain("removed old");
});

test("one file written in the last 24 hours keeps the whole folder", () => {
  const p = project();
  writeFileSync(join(p.debug, "build/serde/h1/out"), "new");
  const r = p.build();
  expect(r.code).toBe(0);
  expect(kept(p)).toBe(true);
  expect(r.out).not.toContain("removed old");
});

test("the limit is 24 hours: 23 hours stays, 25 hours goes", () => {
  for (const [hours, stays] of [[23, true], [25, false]] as const) {
    const p = project();
    const at = new Date(Date.now() - hours * 3600_000);
    utimesSync(join(p.debug, "deps/a.rlib"), at, at);
    expect(p.build().code).toBe(0);
    expect(kept(p)).toBe(stays);
  }
});

test("a ticket's copy, a full build and a failed build clear nothing", () => {
  const copy = project("copy");
  expect(copy.build().code).toBe(0);
  expect(kept(copy)).toBe(true);
  const full = project();
  expect(full.build(["--full"]).code).toBe(0);
  expect(kept(full)).toBe(true);
  const failed = project();
  expect(failed.build([], { FAKE_FAIL: "1" }).code).toBe(7);
  expect(kept(failed)).toBe(true);
});

test("a build that holds any of cargo's locks keeps the folder", async () => {
  for (const lock of LOCKS) {
    const p = project();
    const holder = Bun.spawn(
      ["/usr/bin/perl", "-e", `use Fcntl ":flock"; $| = 1; open(F, "<", $ARGV[0]) && flock(F, LOCK_EX) or die; print "held\\n"; <STDIN>`, join(p.debug, lock)],
      { stdin: "pipe", stdout: "pipe" },
    );
    await holder.stdout.getReader().read();
    try {
      expect(p.build().code).toBe(0);
      expect(kept(p)).toBe(true);
    } finally {
      holder.kill();
      await holder.exited;
    }
    // Let go: the next build clears it.
    expect(p.build().code).toBe(0);
    expect(kept(p)).toBe(false);
  }
});

test("a test or server still running from the folder keeps it", async () => {
  const p = project();
  const script = join(p.debug, "deps/running-test");
  writeFileSync(script, "echo up; read x\n");
  age(p.debug);
  const running = Bun.spawn(["/bin/sh", script], { stdin: "pipe", stdout: "pipe" });
  await running.stdout.getReader().read();
  try {
    expect(p.build().code).toBe(0);
    expect(kept(p)).toBe(true);
  } finally {
    running.kill();
    await running.exited;
  }
});

// Root may delete anything, so there the clean-up can't be made to fail this way.
test.skipIf(process.getuid?.() === 0)("a clean-up that fails leaves the build's exit code at 0 and warns", () => {
  const p = project();
  chmodSync(join(p.debug, "deps"), 0o555);
  const r = p.build();
  expect(r.code).toBe(0);
  expect(r.err).toContain("couldn't remove all of the old quick-build output");
  expect(existsSync(join(p.target, "release/ckanban-rs"))).toBe(true);
});

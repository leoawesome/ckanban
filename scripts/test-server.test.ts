import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chooseServer, ownCrates, ownUnits, parseStamp, rustc, rustTree, seedKey, serverKey } from "./test-server";

const tempDir = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
function run(cmd: string[], cwd: string, env: Record<string, string | undefined> = process.env): string {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

let cache = "";
let seeds = "";
const before = process.env.CKANBAN_TEST_BIN_CACHE;
const beforeSeed = process.env.CKANBAN_TEST_BUILD_SEED;
beforeAll(() => {
  cache = tempDir("ck-test-bin-");
  process.env.CKANBAN_TEST_BIN_CACHE = cache;
  seeds = tempDir("ck-test-seed-");
  process.env.CKANBAN_TEST_BUILD_SEED = seeds;
});
afterAll(() => {
  if (before === undefined) delete process.env.CKANBAN_TEST_BIN_CACHE;
  else process.env.CKANBAN_TEST_BIN_CACHE = before;
  if (beforeSeed === undefined) delete process.env.CKANBAN_TEST_BUILD_SEED;
  else process.env.CKANBAN_TEST_BUILD_SEED = beforeSeed;
});

/**
 * A copy of the project in miniature: rust/ with one source file, the real scripts/build-rust.sh, and a fake cargo
 * (CARGO) that "builds" a server printing `version`. Committed on main.
 */
function makeCopy(version = "v1", lock?: string): { dir: string; env: Record<string, string | undefined> } {
  const dir = tempDir("ck-test-server-");
  run(["git", "init", "-q", "-b", "main"], dir);
  for (const [k, v] of [["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) run(["git", "config", k!, v!], dir);
  mkdirSync(join(dir, "rust", "src"), { recursive: true });
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "web"));
  writeFileSync(join(dir, "web", "index.html"), "<!doctype html>\n");
  writeFileSync(join(dir, "rust", "src", "main.rs"), `// ${version}\n`);
  // A workspace like the real one: the server crate plus a library member.
  writeFileSync(join(dir, "rust", "Cargo.toml"), `[package]\nname = "ckanban-rs"\n\n[workspace]\nmembers = [".", "core"]\n`);
  mkdirSync(join(dir, "rust", "core"));
  writeFileSync(join(dir, "rust", "core", "Cargo.toml"), `[package]\nname = "ckanban-core"\n`);
  if (lock) writeFileSync(join(dir, "rust", "Cargo.lock"), lock);
  writeFileSync(join(dir, ".gitignore"), "node_modules/\nrust/target/\nfake-cargo\n");
  copyFileSync(join(import.meta.dir, "build-rust.sh"), join(dir, "scripts", "build-rust.sh"));
  // Release, local (`--profile local`) and dev builds all write a script that prints the source's first line.
  const cargo = join(dir, "fake-cargo");
  writeFileSync(
    cargo,
    `#!/bin/sh\nout=debug; p=; for a in "$@"; do [ "$p" = --profile ] && out=$a; [ "$a" = --release ] && out=release; p=$a; done\n` +
      // A dev build notes whether it found a seeded library (build/serde), then leaves a build folder in cargo's
      // layout: a library's unit and our own crates' units, outputs, incremental data and lock.
      `if [ $out = debug ]; then if [ -d target/debug/build/serde ]; then s=seeded; else s=fresh; fi\n` +
      `mkdir -p target/debug/build/serde/h1 target/debug/build/ckanban-rs/h2 target/debug/.fingerprint/ckanban-core-h3 target/debug/incremental/x\n` +
      `touch target/debug/libckanban_core.rlib target/debug/.cargo-lock; echo $s > target/debug/seen; fi\n` +
      `mkdir -p target/$out\nprintf '#!/bin/sh\\necho %s\\n' "$(head -1 src/main.rs)" > target/$out/ckanban-rs\nchmod +x target/$out/ckanban-rs\n`,
  );
  chmodSync(cargo, 0o755);
  run(["git", "add", "."], dir);
  run(["git", "commit", "-qm", "init"], dir);
  return { dir, env: { ...process.env, CARGO: cargo, CKANBAN_SIGN: "0" } };
}

/** chooseServer with the copy's fake cargo (CARGO is read when it builds). */
function choose(dir: string, env: Record<string, string | undefined>) {
  const old = process.env.CARGO;
  process.env.CARGO = env.CARGO;
  try {
    return chooseServer(dir, false);
  } finally {
    if (old === undefined) delete process.env.CARGO;
    else process.env.CARGO = old;
  }
}
const says = (bin: string) => run([bin], "/").trim();
const haveRustc = rustc(join(import.meta.dir, "..")) !== null;

test("the stamp and the key", () => {
  expect(parseStamp("tree abc\nrustc rustc 1.0.0 (x)\n")).toEqual({ tree: "abc", rustc: "rustc 1.0.0 (x)" });
  expect(parseStamp("tree abc\n")).toBeNull();
  expect(serverKey(null, "rustc 1")).toBeNull();
  expect(serverKey("abc", null)).toBeNull();
  expect(serverKey("abc", "rustc 1")).not.toBe(serverKey("abd", "rustc 1"));
  expect(serverKey("abc", "rustc 1")).not.toBe(serverKey("abc", "rustc 2"));
});

test("rust/ counts as unchanged only when committed and clean, untracked files included", () => {
  const { dir } = makeCopy();
  const tree = rustTree(dir);
  expect(tree).toBeTruthy();
  mkdirSync(join(dir, "rust", "target"));
  writeFileSync(join(dir, "rust", "target", "x"), "ignored build output\n");
  expect(rustTree(dir)).toBe(tree);
  writeFileSync(join(dir, "rust", "src", "new.rs"), "\n");
  expect(rustTree(dir)).toBeNull();
  rmSync(join(dir, "rust", "src", "new.rs"));
  writeFileSync(join(dir, "rust", "src", "main.rs"), "// edited\n");
  expect(rustTree(dir)).toBeNull();
  const plain = tempDir("ck-test-server-nogit-");
  mkdirSync(join(plain, "rust"));
  expect(rustTree(plain)).toBeNull();
});

test("files outside rust/ that the server builds in (the looks guide) count as part of what it is built from", () => {
  const { dir } = makeCopy();
  const before = rustTree(dir);
  mkdirSync(join(dir, "contracts"));
  writeFileSync(join(dir, "contracts", "looks.md"), "# Guide v1\n");
  expect(rustTree(dir)).toBeNull();
  run(["git", "add", "-A"], dir);
  run(["git", "commit", "-q", "-m", "guide"], dir);
  const v1 = rustTree(dir);
  expect(v1).toBeTruthy();
  expect(v1).not.toBe(before);
  writeFileSync(join(dir, "contracts", "looks.md"), "# Guide v2\n");
  expect(rustTree(dir)).toBeNull();
  run(["git", "commit", "-q", "-am", "guide 2"], dir);
  const v2 = rustTree(dir);
  expect(v2).toBeTruthy();
  expect(v2).not.toBe(v1);
});

test.skipIf(!haveRustc)("a stamped release build is reused, and a change to rust/ never reuses it", () => {
  const { dir, env } = makeCopy("v1");
  run(["/bin/bash", "scripts/build-rust.sh"], dir, env);
  const stamp = readFileSync(join(dir, "rust/target/release/ckanban-rs.stamp"), "utf8");
  expect(parseStamp(stamp)?.tree).toBe(rustTree(dir)!);

  const first = choose(dir, env);
  expect(first.how).toBe("reused");
  expect(first.bin).toBe(join(dir, "node_modules/.cache/ckanban-rs/ckanban-rs"));
  expect(says(first.bin)).toBe("// v1");
  expect(existsSync(join(dir, "rust/target/debug"))).toBe(false);

  // From the cache now, even with the release build gone.
  rmSync(join(dir, "rust/target"), { recursive: true });
  const again = choose(dir, env);
  expect(again.how).toBe("reused");
  expect(again.line).toContain("from cache");
  expect(existsSync(join(dir, "rust/target"))).toBe(false);

  // Uncommitted change: a quick build of the new code.
  writeFileSync(join(dir, "rust/src/main.rs"), "// v2\n");
  const edited = choose(dir, env);
  expect(edited.how).toBe("quick");
  expect(says(edited.bin)).toBe("// v2");

  // Committed: a new key, so again a quick build, and the next check reuses that.
  run(["git", "commit", "-qam", "v2"], dir);
  writeFileSync(join(dir, "rust/src/main.rs"), "// v3\n");
  run(["git", "commit", "-qam", "v3"], dir);
  const committed = choose(dir, env);
  expect(committed.how).toBe("quick");
  expect(says(committed.bin)).toBe("// v3");
  const next = choose(dir, env);
  expect(next.how).toBe("reused");
  expect(says(next.bin)).toBe("// v3");
});

test.skipIf(!haveRustc)("a release binary newer than its stamp (mid-rebuild) or with another tree's stamp is not reused", () => {
  const { dir, env } = makeCopy("v-mid");
  run(["/bin/bash", "scripts/build-rust.sh"], dir, env);
  const bin = join(dir, "rust/target/release/ckanban-rs");
  const later = new Date(Date.now() + 60_000);
  utimesSync(bin, later, later);
  expect(choose(dir, env).how).toBe("quick");

  const other = makeCopy("v-other");
  run(["/bin/bash", "scripts/build-rust.sh"], other.dir, other.env);
  writeFileSync(join(other.dir, "rust/target/release/ckanban-rs.stamp"), `tree 0000000000000000000000000000000000000000\nrustc ${rustc(other.dir)}\n`);
  writeFileSync(join(other.dir, "rust/src/main.rs"), "// v-other2\n");
  run(["git", "commit", "-qam", "next"], other.dir);
  const c = choose(other.dir, other.env);
  expect(c.how).toBe("quick");
  expect(says(c.bin)).toBe("// v-other2");
});

test("build-rust.sh writes no stamp for a dirty rust/", () => {
  const { dir, env } = makeCopy("v-dirty");
  writeFileSync(join(dir, "rust/src/main.rs"), "// dirty\n");
  run(["/bin/bash", "scripts/build-rust.sh"], dir, env);
  expect(existsSync(join(dir, "rust/target/release/ckanban-rs"))).toBe(true);
  expect(existsSync(join(dir, "rust/target/release/ckanban-rs.stamp"))).toBe(false);
});

test.skipIf(!haveRustc)("build-rust.sh makes the light build at the release path; --full makes the release build", () => {
  const { dir, env } = makeCopy("v-light");
  run(["/bin/bash", "scripts/build-rust.sh"], dir, env);
  expect(existsSync(join(dir, "rust/target/local/ckanban-rs"))).toBe(true);
  expect(says(join(dir, "rust/target/release/ckanban-rs"))).toBe("// v-light");
  expect(existsSync(join(dir, "rust/target/release/ckanban-rs.new"))).toBe(false);
  expect(existsSync(join(dir, "rust/target/release/ckanban-rs.stamp"))).toBe(true);

  const full = makeCopy("v-full");
  run(["/bin/bash", "scripts/build-rust.sh", "--full"], full.dir, full.env);
  expect(existsSync(join(full.dir, "rust/target/local"))).toBe(false);
  expect(says(join(full.dir, "rust/target/release/ckanban-rs"))).toBe("// v-full");
  expect(existsSync(join(full.dir, "rust/target/release/ckanban-rs.stamp"))).toBe(true);
});

test("the seed key and our own crates' units", () => {
  const { dir } = makeCopy("v-units", "lock-a\n");
  expect(ownCrates(dir).sort()).toEqual(["ckanban-core", "ckanban-rs", "ckanban_core", "ckanban_rs"]);
  expect(seedKey(dir, "rustc 1")).toBeTruthy();
  expect(seedKey(dir, "rustc 1")).not.toBe(seedKey(dir, "rustc 2"));
  expect(seedKey(dir, null)).toBeNull();
  expect(seedKey(makeCopy("v-nolock").dir, "rustc 1")).toBeNull();
  const debug = tempDir("ck-test-units-");
  for (const d of ["build/serde/h1", "build/ckanban-rs/h2", "build/ckanban-core-h4", ".fingerprint/ckanban-core-h3", ".fingerprint/serde-h5", "deps", "incremental/x"]) mkdirSync(join(debug, d), { recursive: true });
  for (const f of ["libckanban_core.rlib", "libckanban_core.d", "ckanban-rs", "ckanban-rs.d", ".cargo-lock", "deps/libckanban_rs-h6.rlib", "deps/libserde-h7.rlib", "deps/ckanban_rs_extra-h8"]) writeFileSync(join(debug, f), "");
  expect(ownUnits(debug, ownCrates(dir)).sort()).toEqual(
    [".cargo-lock", ".fingerprint/ckanban-core-h3", "build/ckanban-core-h4", "build/ckanban-rs", "ckanban-rs", "ckanban-rs.d", "deps/libckanban_rs-h6.rlib", "incremental", "libckanban_core.d", "libckanban_core.rlib"].sort(),
  );
});

test.skipIf(process.platform !== "darwin")("a fresh copy's build folder starts from the saved libraries, never with our own crates", () => {
  const first = makeCopy("v-seed1", "lock-seed\n");
  writeFileSync(join(first.dir, "rust/src/main.rs"), "// v-seed1b\n");
  const a = choose(first.dir, first.env);
  expect(a.how).toBe("quick");
  expect(a.line).toContain("nothing reused");
  expect(readFileSync(join(first.dir, "rust/target/debug/seen"), "utf8").trim()).toBe("fresh");
  const key = seedKey(first.dir, rustc(first.dir));
  if (!key) return; // no rustc: no seeding at all, the build ran as before (checked above)
  expect(a.line).toContain("saved its libraries");
  const saved = join(seeds, key, "debug");
  expect(existsSync(join(saved, "build/serde/h1"))).toBe(true);
  expect(ownUnits(saved, ownCrates(first.dir))).toEqual([]);

  // A new copy with the same Cargo.lock: seeded before cargo runs, and the server is built from its own source.
  const second = makeCopy("v-seed2", "lock-seed\n");
  writeFileSync(join(second.dir, "rust/src/main.rs"), "// v-seed2b\n");
  const b = choose(second.dir, second.env);
  expect(b.how).toBe("quick");
  expect(b.line).toContain(`libraries reused from shared seed ${key.slice(0, 12)}`);
  expect(readFileSync(join(second.dir, "rust/target/debug/seen"), "utf8").trim()).toBe("seeded");
  expect(says(b.bin)).toBe("// v-seed2b");

  // A seed that somehow holds one of our own crates is never used.
  mkdirSync(join(saved, "build", "ckanban-rs", "h9"), { recursive: true });
  const third = makeCopy("v-seed3", "lock-seed\n");
  writeFileSync(join(third.dir, "rust/src/main.rs"), "// v-seed3b\n");
  const c = choose(third.dir, third.env);
  expect(c.line).toContain("nothing reused");
  expect(readFileSync(join(third.dir, "rust/target/debug/seen"), "utf8").trim()).toBe("fresh");
  expect(says(c.bin)).toBe("// v-seed3b");
});

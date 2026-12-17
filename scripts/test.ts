// `bun run test`: runs the test files in parallel, sharing the machine with other suites that run at the same time.
//
// Several board steps often run the whole suite at once on one machine (one per ticket copy). `bun test --parallel`
// starts one worker per core, and each worker spawns fake claudes and git: five suites meant ~50 workers on 10 cores
// (load average near 100), tests took minutes instead of seconds and timed out. Past two suites a busy machine gets no
// more work done, only slower, so at most two suites run at once (CKANBAN_TEST_SLOTS, default 2); a later one waits for
// a free slot and says so. A suite that shares the machine with another uses half the cores. Related and single-file
// runs never wait for a slot; they share the cores with the full suites going on. CKANBAN_TEST_WORKERS=<n>
// sets the worker count by hand. Extra arguments go to `bun test`.
//
// A full run (--full) on code that already passed stops at once and says so (`--force` runs it anyway);
// `--related` runs only the test files a change can affect. See scripts/test-plan.ts. (The 10,000-ticket freeze check
// is `bun run speedcheck` since P4 removed Bun's daemon.)
//
// The contract tests (test/contract) start the Rust server, so the run first gets one (scripts/test-server.ts): the
// already built server when rust/ is unchanged, otherwise a quick dev build that `cargo test` shares; the release
// build (scripts/build-rust.sh) only in CI or with CKANBAN_TEST_RELEASE=1. It prints which. CKANBAN_TEST_NO_RUST_BUILD=1
// skips that (the release binary must then be there already). `cargo test` (the Rust unit tests) is separate: see
// rust/README.md.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { changedFiles, codeKey, passedAt, recordPass, relatedBase, relatedPlan, rustPackages, SAMPLE } from "./test-plan";
import { chooseServer } from "./test-server";

const cwd = process.cwd();
let rest = process.argv.slice(2);
const force = rest.includes("--force") || process.env.CKANBAN_TEST_FORCE === "1";
const full = rest.includes("--full");
rest = rest.filter(a => !["--force", "--related", "--full"].includes(a));
const TEST_ROOTS = ["./web/src", "./scripts", "./test"];
const runs: string[][] = [];
let packages: string[] = [];
if (full) {
  runs.push(TEST_ROOTS);
} else if (rest.length) {
  if (!rest.some(a => !a.startsWith("-"))) throw new Error("Specify a test path or --full with these options.");
  runs.push([]);
} else {
  const base = process.env.CKANBAN_TEST_BASE || relatedBase(cwd);
  const changed = base ? changedFiles(cwd, base) : [];
  packages = rustPackages(changed);
  const plan = changed.length ? relatedPlan(changed) : { extra: SAMPLE, why: ["No changes to compare, using a small server and UI sample."] };
  for (const reason of plan.why) console.error(reason);
  // Shared startup code is imported by every contract test. Use the explicit selection for those files.
  if (base && changed.some(f => !f.startsWith("rust/") && !f.endsWith(".md"))) {
    runs.push([`--changed=${base}`, "--path-ignore-patterns=**/test/contract/**"]);
  }
  if (plan.extra.length) runs.push(plan.extra.map(f => `./${f}`));
  if (!runs.length && !packages.length) {
    console.log("No related tests for these files.");
    process.exit(0);
  }
}

// A Bun pass cannot stand in for the selected Rust package tests.
const code0 = full && !rest.length ? codeKey(cwd) : null;
const key = code0;
const passed = key && !force ? passedAt(key) : null;
if (passed) {
  const ago = Math.round((Date.now() - passed) / 60_000);
  console.log(`All tests already passed on this exact code ${ago} min ago; not running them again. (--force runs them anyway.)`);
  process.exit(0);
}

const dir = join(tmpdir(), "ckanban-test-slots");
mkdirSync(dir, { recursive: true });
const slots = Math.max(1, Math.floor(Number(process.env.CKANBAN_TEST_SLOTS) || 2));
const cores = availableParallelism();

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** Who holds slot `i`: a pid, -1 while a suite is taking it, or null when it is free (a dead suite's slot is freed). */
function holder(i: number): number | null {
  const slot = join(dir, `slot-${i}`);
  let since: number;
  try {
    since = statSync(slot).mtimeMs;
  } catch {
    return null;
  }
  let pid = 0;
  try {
    pid = Number(readFileSync(join(slot, "pid"), "utf8"));
  } catch {}
  // No pid yet: another suite is taking it right now, unless it died doing so (an old folder).
  const dead = pid > 0 ? !alive(pid) : Date.now() - since > 10_000;
  if (dead) {
    rmSync(slot, { recursive: true, force: true });
    return null;
  }
  return pid || -1;
}

/** Take a free slot (mkdir is atomic, so two suites never share one); null when all are taken. */
function take(): string | null {
  for (let i = 0; i < slots; i++) {
    if (holder(i) !== null) continue;
    const slot = join(dir, `slot-${i}`);
    try {
      mkdirSync(slot);
    } catch {
      continue;
    }
    writeFileSync(join(slot, "pid"), String(process.pid));
    return slot;
  }
  return null;
}

// Only the full suite takes a slot: a related or single-file run is a few files, so it starts at once on a share of
// the cores instead of waiting minutes behind full runs.
const needsSlot = full;
let mine = needsSlot ? take() : null;
if (needsSlot && !mine) {
  console.error(`${slots} other test runs are going on: waiting for one to finish…`);
  const t0 = Date.now();
  while (!(mine = take())) await Bun.sleep(1000);
  console.error(`Waited ${Math.round((Date.now() - t0) / 1000)}s; starting.`);
}
const release = () => mine && rmSync(mine, { recursive: true, force: true });

let others = 0;
for (let i = 0; i < slots; i++) if (join(dir, `slot-${i}`) !== mine && holder(i) !== null) others++;
const fromEnv = Number(process.env.CKANBAN_TEST_WORKERS);
const workers = fromEnv > 0 ? Math.floor(fromEnv) : Math.max(2, Math.floor(cores / (others + 1)));
if (workers < cores) console.error(`${others > 1 ? `${others} other test runs are` : "Another test run is"} going on: using ${workers} of ${cores} cores.`);

// The Rust server the contract tests start (scripts/test-server.ts): reused when rust/ is unchanged, else a quick
// build; a release build only in CI or with CKANBAN_TEST_RELEASE=1. A server set by hand (CKANBAN_CONTRACT_DAEMON)
// or CKANBAN_TEST_NO_RUST_BUILD=1 skips this.
if ((full || rest.length || runs.some(run => run.some(f => f.startsWith("./test/contract/")))) && process.env.CKANBAN_TEST_NO_RUST_BUILD !== "1" && !process.env.CKANBAN_CONTRACT_DAEMON) {
  const server = chooseServer(cwd, !!process.env.CI || process.env.CKANBAN_TEST_RELEASE === "1");
  console.error(server.line);
  if (server.exitCode !== 0) {
    release();
    console.error("The Rust server didn't build (see above); the contract tests need it.");
    process.exit(server.exitCode);
  }
  // The test files read these when they load (test/contract/daemon.ts).
  process.env.CKANBAN_CONTRACT_DAEMON = JSON.stringify([server.bin, "dev"]);
  process.env.CKANBAN_CONTRACT_CLI = JSON.stringify([server.bin]);
}

let child: ReturnType<typeof Bun.spawn> | null = null;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child?.kill(sig));
let code = 0;
if (packages.length) {
  console.error("Testing Rust packages:", packages.join(", "));
  const cargo = join(homedir(), ".cargo/bin/cargo");
  child = Bun.spawn([existsSync(cargo) ? cargo : "cargo", "test", "--locked", ...packages.flatMap(name => ["-p", name])], {
    cwd: join(cwd, "rust"), stdio: ["inherit", "inherit", "inherit"],
  });
  code = await child.exited;
  if (code !== 0) process.exit(code);
}
for (const target of runs) {
  const args = ["test", ...target, `--parallel=${workers}`, "--timeout=60000", "--timings=test/timings.json", ...rest];
  child = Bun.spawn([process.execPath, ...args], { env: process.env, stdio: ["inherit", "inherit", "inherit"] });
  code = await child.exited;
  if (code !== 0) break;
}
release();
// Remember the pass only if the code didn't change while the tests ran.
if (code === 0 && full && !rest.length && key && codeKey(cwd) === code0) recordPass(key);
process.exit(code);

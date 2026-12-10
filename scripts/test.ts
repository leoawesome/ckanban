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
// A full run (no extra arguments) on code that already passed stops at once and says so (`--force` runs it anyway);
// `--related` runs only the test files a change can affect. See scripts/test-plan.ts. (The 10,000-ticket freeze check
// is `bun run speedcheck` since P4 removed Bun's daemon.)
//
// The contract tests (test/contract) start the Rust server, so the run first gets one (scripts/test-server.ts): the
// already built server when rust/ is unchanged, otherwise a quick dev build that `cargo test` shares; the release
// build (scripts/build-rust.sh) only in CI or with CKANBAN_TEST_RELEASE=1. It prints which. CKANBAN_TEST_NO_RUST_BUILD=1
// skips that (the release binary must then be there already). `cargo test` (the Rust unit tests) is separate: see
// rust/README.md.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { changedFiles, codeKey, passedAt, recordPass, relatedBase, relatedPlan } from "./test-plan";
import { chooseServer } from "./test-server";

const cwd = process.cwd();
let rest = process.argv.slice(2);
const force = rest.includes("--force") || process.env.CKANBAN_TEST_FORCE === "1";
const related = rest.includes("--related");
rest = rest.filter((a) => a !== "--force" && a !== "--related");

// Which runs to make: each is a list of `bun test` arguments (paths or filters).
// Tests live next to the code they test (web/src/, scripts/) and in test/ (the contract tests of the Rust server and
// board-wide checks); the full run covers all three folders.
const TEST_ROOTS = ["./web/src", "./scripts", "./test"];
let runs: string[][] = [TEST_ROOTS];
let full = rest.length === 0;
if (related && rest.length === 0) {
  const base = relatedBase(cwd);
  if (base) {
    const changed = changedFiles(cwd, base);
    const plan = relatedPlan(changed);
    if (plan.full) {
      console.error(`--related: ${plan.reason} changed, which can affect any test: running them all.`);
    } else {
      console.error(`--related: ${changed.length} changed file(s); running only the tests they can affect.`);
      // Which contract tests (the Rust server's) it picked, one line per changed server file or contract helper.
      for (const w of plan.why) console.error(`--related:   ${w}`);
      runs = [[`--changed=${base}`]];
      if (plan.extra.length) runs.push(plan.extra.map((f) => `./${f}`));
      full = false;
    }
  } else console.error("--related: no version history here; running every test.");
}

// Skip when this exact code already passed the full suite (a related run is covered by that too).
const code0 = rest.length === 0 ? codeKey(cwd) : null;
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
const needsSlot = runs[0] === TEST_ROOTS && !rest.some((a) => !a.startsWith("-"));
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
if (process.env.CKANBAN_TEST_NO_RUST_BUILD !== "1" && !process.env.CKANBAN_CONTRACT_DAEMON) {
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
for (const target of runs) {
  const args = ["test", ...target, `--parallel=${workers}`, "--timeout=60000", "--timings=test/timings.json", ...rest];
  child = Bun.spawn([process.execPath, ...args], { env: process.env, stdio: ["inherit", "inherit", "inherit"] });
  code = await child.exited;
  if (code !== 0) break;
}
release();
// Remember the pass only if the code didn't change while the tests ran.
if (code === 0 && full && key && codeKey(cwd) === code0) recordPass(key);
process.exit(code);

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
// The run is made of groups (the Rust packages, the tests linked to the changed files, the ones picked by area). Each one
// runs also after another failed; the last lines say how each went and name what failed (scripts/test-groups.ts), and the
// run ends as failed when any did.
//
// The contract tests (test/contract) start the Rust server, so the run first gets one (scripts/test-server.ts): the
// already built server when rust/ is unchanged, otherwise a quick dev build that `cargo test` shares; the release
// build (scripts/build-rust.sh) only in CI or with CKANBAN_TEST_RELEASE=1. It prints which. CKANBAN_TEST_NO_RUST_BUILD=1
// skips that (the release binary must then be there already). `cargo test` (the Rust unit tests) is separate: see
// rust/README.md.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { changedFiles, codeKey, passedAt, recordPass, relatedBase, relatedPlan, rustPackages, SAMPLE, trialTests } from "./test-plan";
import { groupRunner, summary } from "./test-groups";
import { CHROME, preparePage } from "../test/fixtures/trial-page";
import { chooseServer } from "./test-server";

const cwd = process.cwd();
let rest = process.argv.slice(2);
const force = rest.includes("--force") || process.env.CKANBAN_TEST_FORCE === "1";
const full = rest.includes("--full");
rest = rest.filter(a => !["--force", "--related", "--full"].includes(a));
const TEST_ROOTS = ["./web/src", "./scripts", "./test"];
const NO_CONTRACT = "--path-ignore-patterns=**/test/contract/**";
const isContract = (f: string) => f.startsWith("./test/contract/");
const byArea = (list: string[]) => `Tests picked by area (${files(list)})`;
const files = (list: string[]) => `${list.length} file${list.length === 1 ? "" : "s"}`;
const runs: { name: string; target: string[] }[] = [];
let packages: string[] = [];
if (full) {
  runs.push({ name: "All Bun tests", target: TEST_ROOTS });
} else if (rest.length) {
  if (!rest.some(a => !a.startsWith("-"))) throw new Error("Specify a test path or --full with these options.");
  runs.push({ name: "The tests you named", target: [] });
} else {
  const base = process.env.CKANBAN_TEST_BASE || relatedBase(cwd);
  const changed = base ? changedFiles(cwd, base) : [];
  packages = rustPackages(changed);
  const plan = changed.length ? relatedPlan(changed) : { extra: SAMPLE, why: ["No changes to compare, using a small server and UI sample."] };
  for (const reason of plan.why) console.error(reason);
  // Shared startup code is imported by every contract test. Use the explicit selection for those files.
  if (base && changed.some(f => !f.startsWith("rust/") && !f.endsWith(".md"))) {
    runs.push({ name: "Tests linked to the changed files", target: [`--changed=${base}`, NO_CONTRACT] });
  }
  if (plan.extra.length) runs.push({ name: byArea(plan.extra), target: plan.extra.map(f => `./${f}`) });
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

const groups = groupRunner();
/** Groups that can't run without the server, named at the end. */
const blocked: string[] = [];

// The Rust server the contract tests start (scripts/test-server.ts): reused when rust/ is unchanged, else a quick
// build; a release build only in CI or with CKANBAN_TEST_RELEASE=1. A server set by hand (CKANBAN_CONTRACT_DAEMON)
// or CKANBAN_TEST_NO_RUST_BUILD=1 skips this.
if ((full || rest.length || runs.some(run => run.target.some(isContract))) && process.env.CKANBAN_TEST_NO_RUST_BUILD !== "1" && !process.env.CKANBAN_CONTRACT_DAEMON) {
  const server = chooseServer(cwd, !!process.env.CI || process.env.CKANBAN_TEST_RELEASE === "1");
  console.error(server.line);
  if (server.exitCode !== 0) {
    groups.outcomes.push({ name: "Rust server build", state: "failed", code: server.exitCode, failed: [] });
    // Only the contract tests need the server; the rest of each group still runs. Named tests may be either kind.
    for (const run of runs.splice(0)) {
      const contract = run.target.filter(isContract);
      const others = full && !rest.length ? [...run.target, NO_CONTRACT] : run.target.filter(f => !isContract(f));
      if (rest.length) blocked.push(run.name);
      else {
        if (others.length) runs.push({ name: full ? "All Bun tests but the server's" : contract.length ? byArea(others) : run.name, target: others });
        if (full) blocked.push("Server contract tests");
        else if (contract.length) blocked.push(`Server contract tests (${files(contract)})`);
      }
    }
  } else {
    // The test files read these when they load (test/contract/daemon.ts).
    process.env.CKANBAN_CONTRACT_DAEMON = JSON.stringify([server.bin, "dev"]);
    process.env.CKANBAN_CONTRACT_CLI = JSON.stringify([server.bin]);
  }
}

const controller = new AbortController();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => {
  groups.stop(sig);
  controller.abort();
});
// Lets a Ctrl+C that ended the server build arrive before the first group starts.
await Bun.sleep(0);
// Finish Vite before any test workers compete with it. Pass the exact page to every worker.
if (!groups.stopped() && runs.length && CHROME && existsSync(join(cwd, "web/node_modules")) &&
    (rest.length || runs.some(run => !run.target.includes(NO_CONTRACT)))) {
  const tests = trialTests(cwd, [...runs.flatMap(run => run.target), ...rest]);
  if (tests.length) {
    const start = Date.now();
    try {
      const page = await preparePage(cwd, controller.signal);
      process.env.CKANBAN_TRIAL_PAGE = page.dir;
      console.error(page.built ? `Trial page built in ${((Date.now() - start) / 1000).toFixed(1)}s` : "Trial page reused");
    } catch (error) {
      if (!groups.stopped()) {
        console.error("Could not build the trial page", error);
        groups.outcomes.push({ name: "Trial page build", state: "failed", code: 1, failed: [] });
        for (const name of tests) groups.outcomes.push({ name, state: "not run", why: "the trial page didn't build" });
        for (const run of runs.splice(0)) {
          if (run.target.includes(NO_CONTRACT)) { runs.push(run); continue; }
          const paths = [...run.target, ...rest].filter(t => !t.startsWith("-"));
          if (paths.every(t => tests.includes(t.replace(/^\.\//, "")))) continue;
          run.target.push(...tests.map(t => `--path-ignore-patterns=**/${t}`));
          runs.push(run);
        }
      }
    }
  }
}
if (packages.length) {
  console.error("Testing Rust packages:", packages.join(", "));
  const cargo = join(homedir(), ".cargo/bin/cargo");
  await groups.run({
    name: `Rust packages: ${packages.join(", ")}`, cwd: join(cwd, "rust"), results: "stdout",
    // Without --no-fail-fast cargo itself stops at the first package with a failing test.
    cmd: [existsSync(cargo) ? cargo : "cargo", "test", "--locked", "--no-fail-fast", ...packages.flatMap(name => ["-p", name])],
  });
}
for (const { name, target } of runs) {
  await groups.run({
    name, cwd, results: "stderr",
    cmd: [process.execPath, "test", ...target, `--parallel=${workers}`, "--timeout=60000", "--timings=test/timings.json", ...rest],
  });
}
release();
const stopped = groups.stopped();
if (stopped) {
  console.error("Stopped: the remaining tests didn't run.");
  process.exit({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[stopped as "SIGINT" | "SIGTERM" | "SIGHUP"]);
}
for (const name of blocked) groups.outcomes.push({ name, state: "not run", why: "the Rust server didn't build" });
const code = groups.outcomes.flatMap(o => (o.state === "failed" ? [o.code] : []))[0] ?? 0;
// Remember the pass only if the code didn't change while the tests ran.
if (code === 0 && full && !rest.length && key && codeKey(cwd) === code0) recordPass(key);
await new Promise<void>(done => process.stdout.write(`\n${summary(groups.outcomes)}`, () => done()));
process.exit(code);

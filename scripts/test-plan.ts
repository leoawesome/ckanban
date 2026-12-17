// What `bun run test` (scripts/test.ts) runs: the whole suite, nothing (this exact code already passed), or only the
// test files a change can affect (`--related`).
//
// A ticket often runs the full suite several times on code that didn't change in between (after a build, again after
// a review's re-check, again before landing), and each run takes minutes on a busy machine. So a full run that passes
// records a fingerprint of the code it tested, and a later run on the same code says so and stops. While building,
// `--related` runs only the test files that import a changed file (bun's own `--changed`), so a small edit doesn't
// pay for the whole suite; the landing check still runs it in full.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";

/** Where passed fingerprints are kept: one empty file per fingerprint, shared by every copy of the repo on the machine. */
export const PASSED_DIR = join(tmpdir(), "ckanban-test-passed");
const KEEP_DAYS = 7;

/**
 * Files a change to which can't change a test result, left out of the fingerprint: docs (no code reads the repo's
 * Markdown) and the timings file (it only orders the files).
 */
const NOT_CODE = ["*.md", "test/timings.json"];

/** A change to one of these can affect any test (setup, runner, dependencies), so `--related` runs them all. */
const FULL_IF_CHANGED = ["package.json", "bun.lock", "bunfig.toml", "tsconfig.json", "scripts/test.ts", "scripts/test-plan.ts", "scripts/test-server.ts", "scripts/build-rust.sh", "test/preload.ts"];
/**
 * The server is the Rust binary (rust/): bun's import graph doesn't reach it, so a change there runs contract tests
 * (test/contract, which start the binary) picked by RUST_AREAS below; its own unit tests are `cargo test`.
 */
const RUST = "rust/";
const CONTRACT = "test/contract/";
/**
 * Rust areas whose contract tests are known: a changed file under the folder (or the file itself) runs the contract
 * tests whose names start with one of the prefixes, plus CONTRACT_SMOKE. Order matters only for the printed reason.
 * Any other Rust file (no entry here, or SHARED_RUST) runs every contract test: a missing entry never skips a test.
 * Add an area only when its tests are clearly named for it; the feature's full run still covers anything missed.
 */
export const RUST_AREAS: [area: string, tests: string[]][] = [
  // The board's crates (rust/board/crates/<crate>/src/<module>/, map in rust/board/README.md). A module split across
  // crates (sessions, team, chat, huddles) is listed once per crate that holds part of it.
  ["rust/board/crates/runloop/src/quickchat/", ["quickchat"]],
  ["rust/board/crates/huddles/src/huddles/", ["huddle"]],
  ["rust/board/crates/git/src/huddles/", ["huddle"]],
  ["rust/board/crates/prompts/src/team/", ["huddle", "board-extras", "memory", "teammates"]],
  ["rust/board/crates/base/src/team/", ["huddle", "board-extras"]],
  ["rust/board/src/teammates/", ["teammates", "huddle", "schedule-runs-on"]],
  ["rust/board/crates/schedules/src/schedules/", ["schedule", "jobs", "automations"]],
  ["rust/board/crates/browsers/src/browsers/", ["browsers", "cli-remote-browser", "runs-control", "mcp"]],
  ["rust/board/crates/helper/src/helper/", ["helper", "phone-caller"]],
  ["rust/board/crates/sessions/src/sessions/", ["sessions-read", "chat-session", "one-session", "chat"]],
  ["rust/board/crates/base/src/sessions/", ["sessions-read", "chat-session", "one-session", "chat"]],
  ["rust/board/crates/runloop/src/chat/", ["chat"]],
  ["rust/board/crates/data/src/chat/", ["chat"]],
  ["rust/board/crates/base/src/chat/", ["chat"]],
  ["rust/board/crates/data/src/index/lookup.rs", ["tickets-lookup"]],
  ["rust/board/crates/data/src/families/run_plan.rs", ["run-plan"]],
  ["rust/board/crates/data/src/tickets/task_who.rs", ["who-does-tasks"]],
  // Codex, Gemini, Grok and ACP: the contract tests that run them on their fakes (test/fixtures/fake-codex.ts, fake-agy.ts).
  ["rust/board/crates/ais/src/provider/", ["acp-", "chat-rewind-ais", "providers", "ask-ticket", "avatars", "handoff", "lost-session"]],
  ["rust/src/outside/cloudflare/", ["cloudflare", "remote"]],
  ["rust/src/outside/claude_signin.rs", ["claude-signin"]],
  ["rust/src/outside/signin/", ["claude-signin"]],
  ["rust/src/mcp/", ["mcp", "connections", "passes", "cli-", "run-plan"]],
  ["rust/src/cli/", ["cli-"]],
  ["rust/src/looks/", ["looks"]],
  ["rust/src/screenshot.rs", ["screenshot"]],
];
/**
 * Rust code every area shares (crate wiring, routing, the data folder code in rust/core, build files): a change runs
 * every contract test. The crates' top-level files (each board crate's src/lib.rs, rust/board/src/lib.rs,
 * rust/board/crates/base/src/api.rs, rust/board/crates/data/src/core.rs, rust/src/main.rs, routes.rs...) aren't in
 * RUST_AREAS, so they run everything too.
 */
const SHARED_RUST = [/(^|\/)Cargo\.(toml|lock)$/, /(^|\/)build\.rs$/, /^rust\/core\//];
/**
 * Always run on a Rust change, so every server change is checked starting and serving basic routes: the daemon's
 * start and lock (board-start), health, version and cron routes (system), and the board and ticket reads (board-reads).
 */
export const CONTRACT_SMOKE = ["board-start", "system", "board-reads"].map((n) => `${CONTRACT}${n}.test.ts`);
/**
 * Fixtures (the fake claude, sample files) are started or read by path, so bun's import graph doesn't link them to
 * their tests. A change here runs the test files that name the fixture, directly or through a helper in test/.
 */
const FIXTURES = "test/fixtures/";
const TEST_FILE = /\.test\.tsx?$/;

/** Test files that start a source file as a program instead of importing it, so bun's import graph doesn't link them. */
const STARTED_BY_PATH: Record<string, string[]> = {};

function git(cwd: string, args: string[], env?: Record<string, string>): string | null {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  return r.exitCode === 0 ? r.stdout.toString().trim() : null;
}

/**
 * A fingerprint of the code as it is on disk now (committed or not, new files included, ignored files and docs left
 * out), plus the bun version. Null when the folder has no version history: then nothing is skipped.
 */
export function codeKey(cwd: string): string | null {
  const indexPath = git(cwd, ["rev-parse", "--git-path", "index"]);
  if (indexPath === null) return null;
  // A private copy of the index, so the real one (what the user or Claude staged) is left alone.
  const tmpIndex = join(tmpdir(), `ckanban-test-index-${process.pid}-${Date.now()}`);
  try {
    const real = isAbsolute(indexPath) ? indexPath : join(cwd, indexPath);
    if (existsSync(real)) copyFileSync(real, tmpIndex);
    const env = { GIT_INDEX_FILE: tmpIndex };
    if (git(cwd, ["add", "-A"], env) === null) return null;
    if (git(cwd, ["rm", "--cached", "-q", "-r", "--ignore-unmatch", "--", ...NOT_CODE], env) === null) return null;
    const tree = git(cwd, ["write-tree"], env);
    return tree ? `${tree}-bun${Bun.version}` : null;
  } finally {
    rmSync(tmpIndex, { force: true });
  }
}

/** When this exact code last passed the full suite (ms since epoch), or null. */
export function passedAt(key: string, dir = PASSED_DIR): number | null {
  try {
    return statSync(join(dir, key)).mtimeMs;
  } catch {
    return null;
  }
}

/** Note that this code passed the full suite, and forget passes older than a week. */
export function recordPass(key: string, dir = PASSED_DIR): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, key), "");
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  for (const f of readdirSync(dir)) {
    try {
      if (statSync(join(dir, f)).mtimeMs < cutoff) rmSync(join(dir, f), { force: true });
    } catch {}
  }
}

/**
 * What this branch's changes are measured against: where it left main (so every change the ticket made counts, not
 * only the uncommitted ones). Falls back to the last commit.
 */
export function relatedBase(cwd: string): string | null {
  for (const main of ["origin/main", "main"]) {
    const base = git(cwd, ["merge-base", "HEAD", main]);
    if (base) return base;
  }
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** Files changed since `base`: committed, uncommitted and new. */
export function changedFiles(cwd: string, base: string): string[] {
  const diff = git(cwd, ["diff", "--name-only", base]) ?? "";
  const added = git(cwd, ["ls-files", "--others", "--exclude-standard"]) ?? "";
  return [...new Set([...diff.split("\n"), ...added.split("\n")].filter(Boolean))].sort();
}

export type RelatedPlan = { full: true; reason: string } | { full: false; extra: string[]; why: string[] };

/**
 * For `--related`: run everything (a shared file changed), or bun's affected files plus any started by path, plus the
 * contract tests a Rust or contract-helper change can affect (`rustContract`). `why` says which and why, for printing.
 */
export function relatedPlan(changed: string[], cwd = process.cwd()): RelatedPlan {
  for (const f of changed) if (FULL_IF_CHANGED.includes(f)) return { full: true, reason: f };
  const extra = new Set<string>();
  const files = sourceFiles(cwd);
  const contract = [...files.keys()].filter((t) => t.startsWith(CONTRACT) && TEST_FILE.test(t)).sort();
  const picked = rustContract(changed, contract, files);
  for (const t of picked.tests) if (!changed.includes(t)) extra.add(t);
  for (const f of changed) for (const t of STARTED_BY_PATH[f] ?? []) if (!changed.includes(t)) extra.add(t);
  const fixtures = [...new Set(changed.filter((f) => f.startsWith(FIXTURES)).map((f) => f.slice(FIXTURES.length).split("/")[0]))];
  for (const t of fixtureUsers(fixtures, files)) if (!changed.includes(t)) extra.add(t);
  return { full: false, extra: [...extra].sort(), why: picked.why };
}

/**
 * The contract tests (out of `contract`) that changed Rust files and contract helpers can affect, and one line per
 * changed file saying which rule it matched. A Rust file no rule covers or shared Rust code runs them all; a mapped
 * area runs its tests plus CONTRACT_SMOKE. A helper in test/contract runs the test files that use it (helperUsers)
 * plus CONTRACT_SMOKE, or all of them when it is a start-up helper or its users can't be worked out.
 */
export function rustContract(changed: string[], contract: string[], files?: Map<string, string>): { tests: string[]; why: string[] } {
  const tests = new Set<string>();
  const why: string[] = [];
  let all = false;
  for (const f of changed) {
    if (f.startsWith(CONTRACT) && !TEST_FILE.test(f) && /\.tsx?$/.test(f)) {
      const users = files ? helperUsers(f, files) : { all: "importers not worked out" };
      if ("all" in users) {
        why.push(`${f}: contract test helper, ${users.all}, running all contract tests`);
        all = true;
        continue;
      }
      const via = users.via.length ? ` (via ${users.via.join(", ")})` : "";
      why.push(`${f}: contract test helper -> its ${users.tests.length} importer test file(s)${via} + smoke`);
      for (const t of users.tests) tests.add(t);
      for (const t of CONTRACT_SMOKE) if (contract.includes(t)) tests.add(t);
      continue;
    }
    if (!f.startsWith(RUST) || f.endsWith(".md")) continue;
    if (SHARED_RUST.some((re) => re.test(f))) {
      why.push(`${f}: shared server code, running all contract tests`);
      all = true;
      continue;
    }
    const area = RUST_AREAS.find(([a]) => (a.endsWith("/") ? f.startsWith(a) : f === a));
    if (!area) {
      why.push(`${f}: unmapped, running all contract tests`);
      all = true;
      continue;
    }
    const [dir, prefixes] = area;
    const hits = contract.filter((t) => prefixes.some((p) => t.slice(CONTRACT.length).startsWith(p)));
    why.push(`${f}: ${dir} -> ${prefixes.map((p) => `${p}*`).join(", ")} (${hits.length} test file(s)) + smoke`);
    for (const t of [...hits, ...CONTRACT_SMOKE]) if (contract.includes(t)) tests.add(t);
  }
  return { tests: all ? [...new Set([...contract, ...tests])].sort() : [...tests].sort(), why };
}

/**
 * Contract helpers every test starts with (the daemon start-up): a change to them, or to a helper they use, runs
 * every contract test without looking for importers.
 */
export const SHARED_CONTRACT_HELPERS = [`${CONTRACT}daemon.ts`];

/**
 * The test files that use a helper in test/: they import it ("./user-browser", ".../contract/user-browser") or name
 * its file by path ("fake-claude-mcp.ts", for helpers started as a program), directly or through other helpers in
 * test/ that do. `via` lists those helpers. Returns `all` with the reason instead when the users can't be narrowed
 * safely: the helper is gone, a start-up helper (SHARED_CONTRACT_HELPERS) uses it, code outside test/ that sets up
 * the run (scripts/test-server.ts, scripts/test.ts; not this file, which names helpers only in comments) names it, or nothing uses it by a name we can see (a computed
 * dynamic import, say).
 */
export function helperUsers(helper: string, files: Map<string, string>): { tests: string[]; via: string[] } | { all: string } {
  if (SHARED_CONTRACT_HELPERS.includes(helper)) return { all: "a start-up helper every test uses" };
  if (!files.has(helper)) return { all: "deleted or not found, importers not worked out" };
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patternOf = (h: string) => {
    const stem = basename(h).replace(/\.tsx?$/, "");
    const dir = h.split("/").slice(-2, -1)[0]!;
    return {
      imp: new RegExp(`["'](\\./|.*/${esc(dir)}/)${esc(stem)}(\\.tsx?)?["']`),
      path: new RegExp(`["'/]${esc(stem)}\\.tsx?["']`),
      dir: h.slice(0, h.lastIndexOf("/")),
    };
  };
  const uses = (file: string, p: ReturnType<typeof patternOf>) => {
    const text = files.get(file)!;
    if (p.path.test(text)) return true;
    const m = text.match(p.imp);
    return !!m && (!m[1]!.startsWith("./") || file.startsWith(p.dir + "/"));
  };
  const patterns = [patternOf(helper)];
  const reached: string[] = [];
  const helpers = [...files.keys()].filter((f) => f.startsWith("test/") && !TEST_FILE.test(f) && f !== helper);
  for (let grew = true; grew; ) {
    grew = false;
    for (const h of helpers) {
      if (!reached.includes(h) && patterns.some((p) => uses(h, p))) {
        if (SHARED_CONTRACT_HELPERS.includes(h)) return { all: `used by ${h}, a start-up helper every test uses` };
        reached.push(h);
        patterns.push(patternOf(h));
        grew = true;
      }
    }
  }
  const setup = [...files.keys()].find((f) => !f.startsWith("test/") && !TEST_FILE.test(f) && FULL_IF_CHANGED.includes(f) && f !== "scripts/test-plan.ts" && patterns.some((p) => uses(f, p)));
  if (setup) return { all: `named by ${setup}, which sets up every run` };
  // Only test files under test/: a test elsewhere (this script's own) may name a helper as data, not use it.
  const tests = [...files.keys()].filter((f) => f.startsWith("test/") && TEST_FILE.test(f) && patterns.some((p) => uses(f, p))).sort();
  if (!tests.length) return { all: "no test file imports or names it, importers not worked out" };
  return { tests, via: reached.sort() };
}

/** Every .ts/.tsx file the suite can reach, with its text (about 900 small files: a fixed-size scan, done once per run). */
export function sourceFiles(cwd: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (n === "node_modules" || n.startsWith(".")) continue;
      const path = join(dir, n);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(n)) out.set(relative(cwd, path), readFileSync(path, "utf8"));
    }
  };
  for (const root of ["web/src", "scripts", "test"]) walk(join(cwd, root));
  return out;
}

/**
 * Test files that use one of these fixtures (names right under test/fixtures/, e.g. "fake-claude.ts" or "context"):
 * they name it in a path or import, or use a helper in test/ (support, contract, other fixtures) that does.
 */
export function fixtureUsers(fixtures: string[], files: Map<string, string>): string[] {
  if (!fixtures.length) return [];
  const stem = (name: string) => basename(name).replace(/\.tsx?$/, "");
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // A fixture is named by its file name in a path or path part ("fake-claude.ts", "fixtures/context/x").
  const fixturePattern = (f: string) => ({ re: new RegExp(`["'/]${esc(stem(f))}(\\.tsx?)?["'/]`), dir: null as string | null });
  const patterns = fixtures.map(fixturePattern);
  // A helper by an import of it: "./board-env" from its own folder, or ".../support/board-env" from anywhere.
  const helperPattern = (h: string) => {
    const dir = h.split("/").slice(-2, -1)[0];
    return { re: new RegExp(`["'](\\./|.*/${esc(dir)}/)${esc(stem(h))}(\\.tsx?)?["']`), dir: h.slice(0, h.lastIndexOf("/")) };
  };
  const uses = (file: string, p: { re: RegExp; dir: string | null }) => {
    const m = files.get(file)!.match(p.re);
    return !!m && (p.dir === null || !m[1]!.startsWith("./") || file.startsWith(p.dir + "/"));
  };
  // Until nothing new: helpers in test/ (support, contract, other fixtures) that use what changed count as changed too.
  const helpers = [...files.keys()].filter((f) => f.startsWith("test/") && !TEST_FILE.test(f));
  const reached = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const h of helpers) {
      if (!reached.has(h) && patterns.some((p) => uses(h, p))) {
        reached.add(h);
        patterns.push(h.startsWith(FIXTURES) ? fixturePattern(h) : helperPattern(h));
        grew = true;
      }
    }
  }
  return [...files.keys()].filter((f) => TEST_FILE.test(f) && patterns.some((p) => uses(f, p))).sort();
}


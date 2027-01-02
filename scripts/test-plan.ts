// Related checks are the default. Only an explicit --full run can record a full pass.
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

/** Shared setup gets a small sample from both sides. */
const SHARED_SETUP = ["package.json", "bun.lock", "bun.lockb", "web/package.json", "web/bun.lock", "web/bun.lockb", "bunfig.toml", "tsconfig.json", "scripts/test.ts", "scripts/test-plan.ts", "scripts/test-server.ts", "scripts/build-rust.sh", "test/preload.ts"];
/**
 * The server is the Rust binary (rust/): bun's import graph doesn't reach it, so a change there runs contract tests
 * (test/contract, which start the binary) picked by RUST_AREAS below; its own unit tests are `cargo test`.
 */
const RUST = "rust/";
const CONTRACT = "test/contract/";
/** Match server areas to contract test filename prefixes. */
export const RUST_AREAS: [area: string, tests: string[]][] = [
  // The board's crates (rust/board/crates/<crate>/src/<module>/, map in rust/board/README.md). A module split across
  // crates (sessions, team, chat, huddles) is listed once per crate that holds part of it.
  ["rust/board/crates/runloop/src/quickchat/", ["quickchat"]],
  ["rust/board/crates/runloop/src/runloop/sent_ids.rs", ["chat-sent-once"]],
  // Follow-ups: their time, what they wait for, and a run that only waits.
  ["rust/board/crates/runloop/src/runloop/followup.rs", ["waits-for", "waiting-outside", "schedule-firing", "runs-life"]],
  ["rust/board/crates/runloop/src/runloop/followups.rs", ["waits-for", "waiting-outside", "schedule-firing", "runs-life"]],
  ["rust/board/crates/runloop/src/runloop/followup_wait.rs", ["waits-for", "waiting-outside", "schedule-firing", "runs-life"]],
  ["rust/board/crates/runloop/src/runloop/followup_waits.rs", ["waits-for", "waiting-outside", "schedule-firing", "runs-life"]],
  ["rust/board/crates/git/src/git/pr_look.rs", ["waits-for"]],
  ["rust/board/crates/huddles/src/huddles/", ["huddle"]],
  ["rust/board/crates/git/src/huddles/", ["huddle"]],
  ["rust/board/crates/prompts/src/prompts/rules.rs", ["board-parity"]],
  ["rust/board/crates/prompts/src/team/", ["huddle", "board-extras", "memory", "teammates"]],
  ["rust/board/crates/base/src/team/", ["huddle", "board-extras"]],
  ["rust/board/src/dreaming/", ["dreaming"]],
  ["rust/board/src/chatpage/", ["chatpage"]],
  ["rust/board/src/teammates/", ["ais-", "teammates", "huddle", "schedule-runs-on"]],
  ["rust/board/crates/schedules/src/schedules/", ["schedule", "jobs", "automations"]],
  ["rust/board/crates/browsers/src/browsers/", ["browsers", "web-tab", "cli-remote-browser", "runs-control", "mcp"]],
  ["rust/board/crates/helper/src/helper/", ["helper", "phone-caller"]],
  ["rust/board/crates/sessions/src/sessions/", ["sessions-read", "chat-session", "one-session", "chat"]],
  ["rust/board/crates/base/src/sessions/", ["sessions-read", "chat-session", "one-session", "chat"]],
  ["rust/board/crates/runloop/src/chat/", ["chat"]],
  ["rust/board/crates/data/src/chat/", ["chat"]],
  ["rust/board/crates/base/src/chat/", ["chat"]],
  ["rust/board/crates/data/src/index/lookup.rs", ["tickets-lookup"]],
  ["rust/board/crates/data/src/families/run_plan.rs", ["run-plan"]],
  ["rust/board/crates/data/src/families/board.rs", ["task-runs-again", "main-question-wake"]],
  ["rust/board/crates/data/src/tickets/task_who.rs", ["who-does-tasks"]],
  // Making, changing and moving tickets: their answers are recorded (golden/board-writes.json).
  ["rust/board/crates/data/src/tickets/writer.rs", ["board-writes", "board-family-writes", "ticket"]],
  ["rust/board/crates/data/src/tickets/routes.rs", ["board-writes", "board-family-writes", "ticket", "upload-arrived"]],
  ["rust/board/crates/data/src/tickets/snooze.rs", ["snooze"]],
  ["rust/board/crates/data/src/index/attention.rs", ["snooze", "board-items"]],
  // Codex, Gemini, Grok and ACP: the contract tests that run them on their fakes (test/fixtures/fake-codex.ts, fake-agy.ts).
  ["rust/board/crates/ais/src/provider/", ["acp-", "chat-rewind-ais", "providers", "ask-ticket", "avatars", "handoff", "lost-session"]],
  ["rust/src/outside/cloudflare/", ["cloudflare", "remote", "share-address"]],
  // Sharing a ticket by link: its port, people, messages and alerts (test/contract/share.ts sets it up).
  ["rust/src/share/", ["share-"]],
  ["rust/src/mask.rs", ["share-hidden", "passes"]],
  ["rust/board/crates/runloop/src/runloop/share.rs", ["share-messages", "share-people"]],
  // Plan usage and a ticket's Usage tab.
  ["rust/board/crates/sessions/src/extras/", ["board-extras", "plan-sessions"]],
  ["rust/src/outside/claude_signin.rs", ["claude-signin"]],
  ["rust/src/outside/signin/", ["claude-signin"]],
  ["rust/src/mcp/", ["mcp", "connections", "passes", "cli-", "run-plan"]],
  ["rust/src/cli/", ["cli-"]],
  ["rust/src/screenshot.rs", ["screenshot"]],
];
/** Web areas whose behaviour only shows with the server and a real Chrome, and the contract tests that use them so. */
export const WEB_AREAS: [area: string, tests: string[]][] = [["web/src/features/webview/", ["web-tab-window"]]];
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

export const SAMPLE = [...CONTRACT_SMOKE, "web/src/app/keynav.test.ts"];

/** Select the nearest package for each Rust change, including nested board crates. */
export function rustPackages(changed: string[], cwd = process.cwd()): string[] {
  const names = new Set<string>();
  for (const file of changed) {
    // runner_fake.rs and quickchat_fake.rs launch Claude, codex_fake.rs and acp_fake.rs launch the other two.
    if (file === "test/fixtures/fake-claude.ts") {
      names.add("ckanban-board-base");
      names.add("ckanban-board-runloop");
    }
    if (file === "test/fixtures/fake-codex.ts" || file === "test/fixtures/fake-agy.ts") names.add("ckanban-board-ais");
    if (!file.startsWith(RUST) || file.endsWith(".md")) continue;
    if (file === "rust/board/tests/fixtures/prompts.json") {
      names.add("ckanban-board-prompts");
      continue;
    }
    for (let dir = file.slice(0, file.lastIndexOf("/")); dir; dir = dir.split("/").slice(0, -1).join("/")) {
      const manifest = join(cwd, dir, "Cargo.toml");
      if (!existsSync(manifest)) continue;
      const { package: pkg } = Bun.TOML.parse(readFileSync(manifest, "utf8")) as { package?: { name?: string } };
      if (pkg?.name) {
        names.add(pkg.name);
        break;
      }
    }
  }
  return [...names].sort();
}

export function relatedPlan(changed: string[], cwd = process.cwd()) {
  const extra = new Set<string>(changed.some(f => SHARED_SETUP.includes(f)) ? SAMPLE : []);
  if (changed.some(f => f === "web/src/app/styles.css" || (f.startsWith("web/src/") && f.endsWith(".tsx")))) {
    extra.add("scripts/style-scale.test.ts");
  }
  const files = sourceFiles(cwd);
  const contract = [...files.keys()].filter((t) => t.startsWith(CONTRACT) && TEST_FILE.test(t)).sort();
  const picked = rustContract(changed, contract, files);
  for (const t of picked.tests) extra.add(t);
  for (const [area, prefixes] of WEB_AREAS) {
    if (!changed.some((f) => f.startsWith(area) && !f.endsWith(".md"))) continue;
    for (const t of contract) if (prefixes.some((p) => t.slice(CONTRACT.length).startsWith(p))) extra.add(t);
  }
  for (const f of changed) for (const t of STARTED_BY_PATH[f] ?? []) if (!changed.includes(t)) extra.add(t);
  const fixtures = [...new Set(changed.filter((f) => f.startsWith(FIXTURES)).map((f) => f.slice(FIXTURES.length).split("/")[0]))];
  for (const t of fixtureUsers(fixtures, files)) if (!changed.includes(t)) extra.add(t);
  return { extra: [...extra].sort(), why: picked.why };
}

/** Unknown or shared areas keep the smoke checks alongside any known matches. */
export function rustContract(changed: string[], contract: string[], files?: Map<string, string>): { tests: string[]; why: string[] } {
  const tests = new Set<string>();
  const why: string[] = [];
  const smoke = () => {
    for (const t of CONTRACT_SMOKE) if (contract.includes(t)) tests.add(t);
  };
  for (const f of changed) {
    // Golden reads these by name. Chat and launches read their files directly.
    const recording = /^test\/contract\/golden\/([^/]+)\.json$/.exec(f)?.[1];
    if (recording) {
      const owner = recording === "chat" ? "chat-golden" : recording === "launches" ? "launch-golden" : recording;
      const test = `${CONTRACT}${owner}.test.ts`;
      if (contract.includes(test)) {
        tests.add(test);
        why.push(`${f}: recorded answers -> ${test}`);
      }
      continue;
    }
    if (f.startsWith(CONTRACT) && TEST_FILE.test(f) && contract.includes(f)) tests.add(f);
    if (f.startsWith(CONTRACT) && !TEST_FILE.test(f) && /\.tsx?$/.test(f)) {
      const users = files ? helperUsers(f, files) : { all: "importers not worked out" };
      if ("all" in users) {
        why.push(`${f}: contract test helper, ${users.all}, smoke`);
        smoke();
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
      why.push(`${f}: shared server code, smoke`);
      smoke();
      continue;
    }
    const area = RUST_AREAS.find(([a]) => (a.endsWith("/") ? f.startsWith(a) : f === a));
    if (!area) {
      why.push(`${f}: unmapped, smoke`);
      smoke();
      continue;
    }
    const [dir, prefixes] = area;
    const hits = contract.filter((t) => prefixes.some((p) => t.slice(CONTRACT.length).startsWith(p)));
    why.push(`${f}: ${dir} -> ${prefixes.map((p) => `${p}*`).join(", ")} (${hits.length} test file(s)) + smoke`);
    for (const t of [...hits, ...CONTRACT_SMOKE]) if (contract.includes(t)) tests.add(t);
  }
  return { tests: [...tests].sort(), why };
}

/**
 * Shared startup helpers use the smoke sample instead of following every import.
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
  const setup = [...files.keys()].find((f) => !f.startsWith("test/") && !TEST_FILE.test(f) && SHARED_SETUP.includes(f) && f !== "scripts/test-plan.ts" && patterns.some((p) => uses(f, p)));
  if (setup) return { all: `named by ${setup}, which sets up every run` };
  // Only test files under test/: a test elsewhere (this script's own) may name a helper as data, not use it.
  const tests = [...files.keys()].filter((f) => f.startsWith("test/") && TEST_FILE.test(f) && patterns.some((p) => uses(f, p))).sort();
  if (!tests.length) return { all: "no test file imports or names it, importers not worked out" };
  return { tests, via: reached.sort() };
}

/** Every .ts/.tsx file the suite can reach, with its text (about 900 small files: a fixed-size scan, done once per run). */
export function sourceFiles(cwd: string, roots = ["web/src", "scripts", "test"]): Map<string, string> {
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
  for (const root of roots) walk(join(cwd, root));
  return out;
}

// daemon.ts installs these on PATH. Follow controls through helpers, plus calls that use default
// replies without setting a control (ticket runs, side calls, model lists, guest turns and handovers).
const DAEMON_FAKES = [
  {
    file: "fake-claude.ts",
    controls: /\bfakeMode\b|\bFAKE_(?:CLAUDE|MODE|TRANSCRIPT|SCRIPT_DIR|ARGS_FILE)\b/,
    defaults: ["board-items", "tickets", "huddle", "mcp", "remote", "schedule-runs-on", "schedules"],
  },
  {
    file: "fake-codex.ts",
    controls: /\bFAKE_CODEX/,
    defaults: ["ask-ticket", "desk-moments", "huddle-meeting", "mcp", "mcp-create-teammate", "teammates-delete"],
  },
  {
    file: "fake-agy.ts",
    controls: /\bFAKE_(?:AGY|GROK)/,
    defaults: ["acp-send-now", "acp-stop-queue", "chat-guest", "desk-moments", "teammates-delete"],
  },
];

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
  const controls: RegExp[] = [];
  const defaults = new Set<string>();
  const addControls = (name: string) => {
    const fake = DAEMON_FAKES.find(f => f.file === name);
    if (!fake) return;
    // Claude's other controls have no provider prefix. Read the names from the fake itself.
    const keys = files.get(FIXTURES + name)?.match(/\bFAKE_[A-Z_0-9]+\b/g) ?? [];
    const re = keys.length ? new RegExp(`${fake.controls.source}|\\b(?:${[...new Set(keys)].join("|")})\\b`) : fake.controls;
    controls.push(re);
    for (const test of fake.defaults) defaults.add(`${CONTRACT}${test}.test.ts`);
  };
  for (const fixture of fixtures) addControls(fixture);
  // A helper by an import of it: "./board-env" from its own folder, or ".../support/board-env" from anywhere.
  const helperPattern = (h: string) => {
    const dir = h.split("/").slice(-2, -1)[0];
    return { re: new RegExp(`["'](\\./|.*/${esc(dir)}/)${esc(stem(h))}(\\.tsx?)?["']`), dir: h.slice(0, h.lastIndexOf("/")) };
  };
  const uses = (file: string, p: { re: RegExp; dir: string | null }) => {
    const m = files.get(file)!.match(p.re);
    return !!m && (p.dir === null || !m[1]!.startsWith("./") || file.startsWith(p.dir + "/"));
  };
  const affected = (file: string) => patterns.some(p => uses(file, p)) ||
    (file.startsWith("test/") && !file.startsWith(FIXTURES) && controls.some(re => re.test(files.get(file)!)));
  // Until nothing new: helpers in test/ (support, contract, other fixtures) that use what changed count as changed too.
  const helpers = [...files.keys()].filter((f) => f.startsWith("test/") && !TEST_FILE.test(f));
  const reached = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const h of helpers) {
      if (!reached.has(h) && affected(h)) {
        reached.add(h);
        // Every daemon importer would otherwise run, even tests that never start an AI.
        if (SHARED_CONTRACT_HELPERS.includes(h)) continue;
        if (h.startsWith(FIXTURES)) addControls(basename(h));
        patterns.push(h.startsWith(FIXTURES) ? fixturePattern(h) : helperPattern(h));
        grew = true;
      }
    }
  }
  const selected = new Set([...files.keys()].filter(f => TEST_FILE.test(f) && affected(f)));
  if (SHARED_CONTRACT_HELPERS.some(h => reached.has(h))) {
    for (const t of [...CONTRACT_SMOKE, "test/contract/runs-life.test.ts"]) if (files.has(t)) selected.add(t);
    for (const test of defaults) if (files.has(test)) selected.add(test);
  }
  return [...selected].sort();
}

// The related --changed group excludes contract tests. The area group names them explicitly.
// Bun accepts a path, a folder, or a substring such as "web-tab".
export function trialTests(cwd: string, targets: string[], files = sourceFiles(cwd, ["test"])) {
  const filters = targets.filter(t => !t.startsWith("-")).map(t => isAbsolute(t) ? relative(cwd, t) : t);
  return fixtureUsers(["web-trial.ts"], files).filter(file => filters.some(t => {
    if (t === "." || t === "./") return true;
    if (t.startsWith("./") || existsSync(join(cwd, t))) {
      const path = relative(cwd, join(cwd, t));
      return file === path || file.startsWith(path + "/");
    }
    return file.includes(t);
  }));
}

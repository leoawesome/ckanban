// Starts a real ckanban daemon as a separate process for the contract tests, and talks to it from the outside only:
// HTTP, the CLI and the data folder's files. Nothing here (or in any test/contract file) imports from src/ or web/.
// The server is the Rust binary: `bun run test` picks or builds one (scripts/test-server.ts) and points the tests at it
// through CKANBAN_CONTRACT_DAEMON / CKANBAN_CONTRACT_CLI (below); a plain `bun test` uses the release binary
// `rust/target/release/ckanban-rs` (scripts/build-rust.sh).
//
// Each daemon gets its own temp data folder (CKANBAN_HOME), temp HOME, temp Claude config folder, a fake `claude`
// (test/fixtures/fake-claude.ts), stub osascript/caffeinate/open/tailscale/gh on PATH and a stub Google Chrome
// (CKANBAN_CHROME_BIN) for board browsers, so it never touches the real ~/.claude-kanban, the real repo or the user's
// Chrome, or shows Mac banners. The board's project folder is a plain temp folder (no git).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..", "..");

/** A command from an env var holding a JSON array of strings; unset or empty gives `fallback`. Bad JSON stops the run. */
export function commandFromEnv(name: string, fallback: string[], env: Record<string, string | undefined> = process.env): string[] {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${name} must be a JSON array of strings, e.g. ["/path/to/server","dev"]; could not parse it: ${(e as Error).message}`);
  }
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === "string" && x !== "")) {
    throw new Error(`${name} must be a non-empty JSON array of non-empty strings, e.g. ["/path/to/server","dev"]; got ${raw}`);
  }
  return v as string[];
}

/**
 * The one place that says how to start the server and run the CLI. Another server is tested by setting
 * CKANBAN_CONTRACT_DAEMON and CKANBAN_CONTRACT_CLI to JSON arrays, e.g. '["/tmp/ckanban-rs","dev"]'.
 */
export const SERVER_BIN = join(REPO, "rust", "target", "release", "ckanban-rs");
export const DAEMON_CMD = commandFromEnv("CKANBAN_CONTRACT_DAEMON", [SERVER_BIN, "dev"]);
export const CLI_CMD = commandFromEnv("CKANBAN_CONTRACT_CLI", [SERVER_BIN]);
export const FAKE_CLAUDE = join(REPO, "test", "fixtures", "fake-claude.ts");
export const FAKE_CODEX = join(REPO, "test", "fixtures", "fake-codex.ts");
export const FAKE_AGY = join(REPO, "test", "fixtures", "fake-agy.ts");

export interface Daemon {
  /** The started server's process id. */
  pid: number;
  port: number;
  url: string;
  /** The phone access listener's port (CKANBAN_REMOTE_PORT); only `tailscale serve` would call it on a real Mac. */
  remotePort: number;
  /** The Cloudflare gate port (CKANBAN_CF_PORT); only `cloudflared` would call it on a real Mac. */
  cfPort: number;
  /** The share port (CKANBAN_SHARE_PORT), where colleagues read a shared ticket; it listens only while something is shared. */
  sharePort: number;
  /** The data folder (what ~/.claude-kanban is for a real install). */
  home: string;
  /** The board's project folder. */
  project: string;
  /** Every start of the stub Chrome so far, one argv (without the binary) per start. */
  chromeStarts(): string[][];
  env: Record<string, string>;
  /** fetch against the daemon; JSON bodies are encoded, the answer parsed when it is JSON. */
  api<T = any>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; data: T; text: string }>;
  /** Runs the ckanban CLI against this daemon (cwd defaults to the project folder). */
  cli(args: string[], cwd?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  log(): string;
  /** Resolves with the exit code once the server process ends on its own (e.g. after POST /api/restart). */
  exited(): Promise<number>;
  /** Starts the server again on the same data folder, port and env (what launchd does after a restart). */
  respawn(): Promise<void>;
  /** Sends a signal to the running server process (SIGTERM: the shutdown a launchd stop or a crash-free quit does). */
  kill(signal?: NodeJS.Signals): void;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port;
  s.stop(true);
  return p;
}

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * A folder of do-nothing commands put first on PATH: no Mac banners, no keep-awake, no browser, no Tailscale on PATH.
 * (The daemon prefers /Applications/Tailscale.app's own binary when it is installed: tests must not reach the code
 * that runs Tailscale, see remote.test.ts.)
 */
function stubBin(extra: Record<string, string> = {}): string {
  const dir = tmp("ck-contract-bin-");
  const scripts: Record<string, string> = {};
  for (const name of ["osascript", "caffeinate", "open", "tailscale", "terminal-notifier"]) scripts[name] = "#!/bin/sh\nexit 0\n";
  // GitHub CLI: always "not logged in", so a bug report (report_bug, POST /api/bug-report) never reaches GitHub.
  scripts.gh = "#!/bin/sh\necho 'To get started with GitHub CLI, please run:  gh auth login' >&2\nexit 4\n";
  // Board browsers start Google Chrome; this stub only writes down how it was started (one JSON argv per line, in
  // chrome-starts.jsonl next to it) and exits at once, so a start fails the way a Chrome that closes right away does.
  scripts["google-chrome"] = `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(join(dir, "chrome-starts.jsonl"))}, JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exit(1);\n`;
  // The board runs `claude`; this is the fake one.
  scripts.claude = `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`;
  // And `codex app-server`: never the Mac's real Codex (the board finds this one first on PATH).
  scripts.codex = `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CODEX}" "$@"\n`;
  // And Gemini's `agy acp`: never the Mac's real agy (HOME is a temp folder, so ~/.gemini/bin/agy isn't there either).
  scripts.agy = `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`;
  // And `grok agent stdio`: the same fake in Grok's dialect, never the Mac's real grok (~/.local/bin may be on PATH).
  scripts.grok = `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`;
  for (const [name, text] of Object.entries({ ...scripts, ...extra })) {
    const f = join(dir, name);
    writeFileSync(f, text);
    chmodSync(f, 0o755);
  }
  return dir;
}

export interface StartOptions {
  /** The server to start; DAEMON_CMD when unset. */
  cmd?: string[];
  fakeMode?: string;
  /** Extra env for the daemon and the CLI (wins over the defaults below). */
  env?: Record<string, string>;
  /**
   * More commands for the stub folder first on PATH: name to script text (e.g. a `gh` that records its arguments).
   * A name given here replaces the default stub of that name.
   */
  stubs?: Record<string, string>;
  /** Runs after the temp folders exist and before the daemon starts: seed data files or Claude credentials here. */
  before?: (dirs: { home: string; claudeDir: string; project: string }) => void;
}

export async function startDaemon(opts: StartOptions = {}): Promise<Daemon> {
  const root = tmp("ck-contract-");
  const home = join(root, "data");
  const userHome = join(root, "home");
  const project = join(root, "project");
  const claudeDir = join(root, "claude-config");
  // claude-config/projects: where Claude keeps transcripts; the daemon watches it as on a real Mac.
  for (const d of [home, userHome, project, join(claudeDir, "projects")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(project, "README.md"), "# Contract test project\n");
  const bin = stubBin(opts.stubs);
  const port = await freePort();
  let remotePort = await freePort();
  while (remotePort === port) remotePort = await freePort();
  let cfPort = await freePort();
  while (cfPort === port || cfPort === remotePort) cfPort = await freePort();
  let sharePort = await freePort();
  while ([port, remotePort, cfPort].includes(sharePort)) sharePort = await freePort();
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: userHome,
    CKANBAN_HOME: home,
    CKANBAN_PORT: String(port),
    CKANBAN_REMOTE_PORT: String(remotePort),
    CKANBAN_CF_PORT: String(cfPort),
    CKANBAN_SHARE_PORT: String(sharePort),
    // The board looks at its share address from outside: here straight at the port, never on the internet.
    CKANBAN_SHARE_PROBE: `http://127.0.0.1:${sharePort}`,
    CKANBAN_CLAUDE_BIN: join(bin, "claude"),
    // The fake Codex (the stub folder's `codex`, first on PATH, so no CKANBAN_CODEX_BIN that would change every
    // recorded launch's environment): its log of what the board sent it of what the board sent it, and its state ({signedOut}).
    FAKE_CODEX_LOG: join(root, "codex-log.jsonl"),
    FAKE_CODEX_STATE: join(root, "codex-state.json"),
    // The fake agy's log and state ({signedOut}), as the fake Codex's.
    FAKE_AGY_LOG: join(root, "agy-log.jsonl"),
    FAKE_AGY_STATE: join(root, "agy-state.json"),
    // The fake grok's, apart from agy's.
    FAKE_GROK_LOG: join(root, "grok-log.jsonl"),
    FAKE_GROK_STATE: join(root, "grok-state.json"),
    // Never the user's real Chrome (the daemon falls back to /Applications/Google Chrome.app without it).
    CKANBAN_CHROME_BIN: join(bin, "google-chrome"),
    // Never the Mac's real Tailscale (the daemon prefers /Applications/Tailscale.app over PATH): turning phone access off
    // in a test once removed the user's own phone link.
    CKANBAN_TAILSCALE: join(bin, "tailscale"),
    // On the phone port only Tailscale's forwarder (root on a real Mac) is the user; here this test process stands in
    // for it (phone.ts). phone-caller.test.ts clears it to check that a program of this user is refused.
    CKANBAN_PHONE_FORWARDER_UID: String(process.getuid?.() ?? ""),
    CLAUDE_CONFIG_DIR: claudeDir,
    FAKE_MODE: opts.fakeMode ?? "ok",
    FAKE_ARGS_FILE: join(root, "claude-args.jsonl"),
    TMPDIR: tmpdir(),
    // Never the real board's run temp folders (<system temp>/ckanban-runs): a test daemon removes the ones it doesn't
    // know at start, and with the system TMPDIR that once deleted the folders of runs still going on the real board.
    CKANBAN_RUN_TEMP_ROOT: join(root, "run-temp"),
    // Nor Claude Code's working files of the real board's sessions (/tmp/claude-<uid>).
    CKANBAN_CLAUDE_TEMP_ROOT: join(root, "claude-temp"),
    LANG: "en_US.UTF-8",
    // The test's own time zone (bun test runs in UTC), so local day keys (spend) agree on both sides.
    TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
    // Plan usage never reaches Anthropic or the Mac keychain: a closed local port unless a test starts its own fake.
    CKANBAN_USAGE_URL: "http://127.0.0.1:9/api/oauth/usage",
    CKANBAN_NO_KEYCHAIN: "1",
    // No version checks and no updates of AI tools: ai-tools.test.ts turns them on with stand-ins of its own.
    CKANBAN_AI_TOOLS: "off",
    // Never watches the Mac's log for the "data from other apps" popup: disk-access.test.ts has a stand-in of its own.
    CKANBAN_TCC_LOG_BIN: "/usr/bin/false",
    // This test process: the daemon stops by itself once it is gone (rust/src/parent_watch.rs), so a cut-off test run
    // whose afterAll never ran leaves no copy running for days.
    CKANBAN_PARENT_PID: String(process.pid),
    ...opts.env,
  };
  opts.before?.({ home, claudeDir, project });
  const logFile = join(root, "daemon.log");
  const spawn = (n: number) => Bun.spawn(opts.cmd ?? DAEMON_CMD, {
    env, cwd: project, stdout: Bun.file(n ? `${logFile}.${n}` : logFile), stderr: Bun.file(join(root, n ? `daemon.err.log.${n}` : "daemon.err.log")),
  });
  let starts = 0;
  let proc = spawn(starts);
  const url = `http://127.0.0.1:${port}`;
  const log = () => {
    let out = "";
    for (let n = 0; n <= starts; n++) {
      for (const f of ["daemon.log", "daemon.err.log"]) {
        try {
          out += readFileSync(join(root, n ? `${f}.${n}` : f), "utf8");
        } catch {}
      }
    }
    return out;
  };

  const api: Daemon["api"] = async (method, path, body, headers = {}) => {
    const res = await fetch(url + path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, data, text };
  };

  const ready = async () => {
    const signal = AbortSignal.timeout(30_000);
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`daemon exited with ${proc.exitCode}:\n${log()}`);
      try {
        if ((await fetch(`${url}/api/profiles`, { signal })).ok) break;
      } catch {}
      if (signal.aborted) {
        proc.kill("SIGKILL");
        throw new Error(`daemon GET /api/profiles did not answer on ${url} within 30s:\n${log()}`);
      }
      await Bun.sleep(100);
    }
  };
  await ready();
  const exited = () => proc.exited;
  const kill = (signal: NodeJS.Signals = "SIGTERM") => proc.kill(signal);
  const respawn = async () => {
    await proc.exited;
    proc = spawn(++starts);
    await ready();
  };

  const cli: Daemon["cli"] = async (args, cwd = project) => {
    const p = Bun.spawn([...CLI_CMD, ...args], { env, cwd, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  };

  const stop = async () => {
    proc.kill("SIGTERM");
    const killed = await Promise.race([proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!killed) {
      proc.kill("SIGKILL");
      await proc.exited;
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  };

  const chromeStarts = () => {
    try {
      return readFileSync(join(bin, "chrome-starts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
    } catch {
      return [];
    }
  };

  return { get pid() { return proc.pid; }, port, url, remotePort, cfPort, sharePort, home, project, env, chromeStarts, api, cli, log, exited, respawn, kill, stop };
}

/** Polls `fn` until it returns a truthy value (or throws after `ms`). */
export async function until<T>(fn: () => T | Promise<T>, ms = 15_000, what = "condition"): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

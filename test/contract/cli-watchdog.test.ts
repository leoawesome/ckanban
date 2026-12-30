// Outside-in contract for `ckanban watchdog` and `ckanban fix` (contracts/cli.md section 2): the check that reloads the
// daemon's launchd job when macOS can't start it. Runs in the CLI sandbox (cli-support.ts): stub launchctl and
// osascript first on PATH, temp HOME and data folder, so nothing reaches the real launchd jobs or ~/.claude-kanban.
//
// The real-launchd check at the bottom loads a throwaway job (a test label whose program exits 78) and runs `fix`
// against it; it only runs with CKANBAN_REAL_LAUNCHD_TEST=1 (macOS may show a "background item" notice for it).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CMD } from "./daemon";
import { type FakeBoard, fakeBoard, type Sandbox, sandbox } from "./cli-support";

setDefaultTimeout(60_000);

const UID = process.getuid!();
const JOB = `gui/${UID}/io.ckanban.daemon`;
const WD = `gui/${UID}/io.ckanban.watchdog`;
const STUCK = [
  `${JOB} = {`, "\tactive count = 0", "\tstate = spawn scheduled", "\targuments = {", "\t\tstate = nested", "\t}", "\truns = 41", "\tlast exit code = 78: EX_CONFIG", "}",
].join("\n");
const MIN = 60_000;

let sb: Sandbox;
let fb: FakeBoard;

beforeAll(() => {
  sb = sandbox("ck-cli-watchdog-");
  // What the board says at /api/health: `fix` tells it from another program by "claude".
  fb = fakeBoard((r) => (r.path === "/api/health" ? { json: { claude: true, git: true, gh: false, pty: true } } : undefined));
});

afterAll(() => {
  fb?.stop();
  sb?.cleanup();
});

function assertSandboxed() {
  for (const name of ["launchctl", "osascript"]) expect(Bun.which(name, { PATH: sb.env.PATH })).toBe(join(sb.bin, name));
  expect(sb.env.HOME.startsWith(sb.root)).toBe(true);
}

const newCalls = (before: number) => sb.calls().slice(before);
const plistPath = () => join(sb.home, "Library", "LaunchAgents", "io.ckanban.daemon.plist");
const wdPlistPath = () => join(sb.home, "Library", "LaunchAgents", "io.ckanban.watchdog.plist");
/** What `ckanban fix` asks launchd when it sets up a missing watchdog job. */
const ensureCalls = () => [`launchctl bootout ${WD}`, `launchctl print ${WD}`, `launchctl bootstrap gui/${UID} ${wdPlistPath()}`];
/** A daemon reload: bootout, wait, bootstrap, then a kickstart (a Mac whose launchd holds back RunAtLoad starts it all the same). */
const reloadCalls = (plist = plistPath()) => [
  `launchctl bootout ${JOB}`, `launchctl print ${JOB}`, `launchctl bootstrap gui/${UID} ${plist}`, `launchctl kickstart ${JOB}`,
];
/** A daemon plist like `install` writes, with extra EnvironmentVariables. */
function daemonPlist(program: string, env: Record<string, string>) {
  const vars = Object.entries(env).map(([k, v]) => `    <key>${k}</key>\n    <string>${v}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.ckanban.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>${program}</string>
    <string>dev</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${vars}
  </dict>
</dict>
</plist>
`;
}
const file = (name: string) => join(sb.data, name);
const state = () => (existsSync(file("watchdog.json")) ? JSON.parse(readFileSync(file("watchdog.json"), "utf8")) : null);
const notices = () => (existsSync(file("watchdog-notices.json")) ? JSON.parse(readFileSync(file("watchdog-notices.json"), "utf8")) : []);
const log = () => (existsSync(file("daemon.log")) ? readFileSync(file("daemon.log"), "utf8") : "");
const stuck = { LAUNCHCTL_PRINT: "0", LAUNCHCTL_PRINT_OUT: STUCK, LAUNCHCTL_GONE_AFTER_BOOTOUT: "1", CKANBAN_FIX_WAIT_MS: "0" };

function reset() {
  for (const f of ["watchdog.json", "watchdog-notices.json", "daemon-restarting", "daemon.log"]) rmSync(file(f), { force: true });
  rmSync(join(sb.bin, "calls.log.gone"), { force: true });
  rmSync(wdPlistPath(), { force: true });
  mkdirSync(join(sb.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPath(), "<plist/>");
}

describe("watchdog", () => {
  test("the board answers: nothing asked of launchd, nothing printed, state cleared", async () => {
    assertSandboxed();
    reset();
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: 1, lastCheckAt: 2 }));
    let before = sb.calls().length;
    let r = await sb.run(["watchdog"], { env: { CKANBAN_PORT: String(fb.port) } });
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(newCalls(before)).toEqual([]);
    expect(state()).toBeNull();
    // After reloads the count stays until the board has answered for 5 minutes.
    writeFileSync(file("watchdog.json"), JSON.stringify({ reloads: 2, gaveUp: true }));
    r = await sb.run(["watchdog"], { env: { CKANBAN_PORT: String(fb.port) } });
    expect(state()).toMatchObject({ reloads: 2, gaveUp: true });
    expect(typeof state().healthySince).toBe("number");
    writeFileSync(file("watchdog.json"), JSON.stringify({ ...state(), healthySince: Date.now() - 5 * MIN }));
    before = sb.calls().length;
    r = await sb.run(["watchdog"], { env: { CKANBAN_PORT: String(fb.port) } });
    expect(newCalls(before)).toEqual([]);
    expect(state()).toBeNull();
  });

  test("the job isn't loaded (stopped on purpose): only a print, nothing else", async () => {
    assertSandboxed();
    reset();
    const before = sb.calls().length;
    const r = await sb.run(["watchdog"]);
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`]);
    expect(state()).toBeNull();
  });

  test("down: first seen waits; down for 3 minutes reloads, logs and queues a notice", async () => {
    assertSandboxed();
    reset();
    let before = sb.calls().length;
    let r = await sb.run(["watchdog"], { env: stuck });
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`]);
    expect(state()).toMatchObject({ reloads: 0, gaveUp: false, unloadedByWatchdog: false });
    expect(state().lastRuns).toBeUndefined();
    expect(typeof state().downSince).toBe("number");

    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 4 * MIN }));
    before = sb.calls().length;
    r = await sb.run(["watchdog"], { env: stuck });
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, ...reloadCalls()]);
    expect(state()).toMatchObject({ reloads: 1, unloadedByWatchdog: false });
    expect(log()).toMatch(/^ckanban watchdog \d{4}-\d\d-\d\d \d\d:\d\d:\d\d: the watchdog: the board wasn't answering \(macOS keeps failing to start it \(last exit 78: EX_CONFIG, 41 tries\)\); reloaded its launchd job \(try 1 of 3, launchctl bootstrap exit 0\)\n$/);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ kind: "reload" });
    expect(notices()[0].text).toMatch(/^The board stopped answering on \w{3} \d{1,2} \w{3} at \d\d:\d\d and macOS couldn't start it again, so the watchdog reloaded it \(try 1 of 3\)\.$/);
  });

  test("a failed bootstrap after its own bootout: not 'stopped on purpose', it keeps trying and says so", async () => {
    assertSandboxed();
    reset();
    // The daemon's shutdown (caused by the bootout) writes a restart marker; it mustn't hold off the next try.
    const failing = { ...stuck, LAUNCHCTL_GONE_STAYS: "1", LAUNCHCTL_BOOTSTRAP: "5", LAUNCHCTL_BOOTOUT_MARK: file("daemon-restarting") };
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 4 * MIN, lastCheckAt: Date.now() - MIN }));
    let before = sb.calls().length;
    let r = await sb.run(["watchdog"], { env: failing });
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    const bootstrap = `launchctl bootstrap gui/${UID} ${plistPath()}`;
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, `launchctl bootout ${JOB}`, `launchctl print ${JOB}`, ...Array(5).fill(bootstrap), `launchctl print ${JOB}`]);
    expect(state()).toMatchObject({ reloads: 1, unloadedByWatchdog: true });
    expect(existsSync(file("daemon-restarting"))).toBe(false);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ kind: "reload-failed" });
    expect(notices()[0].text).toMatch(/^On .+ at \d\d:\d\d the board was down and reloading it failed \(launchctl bootstrap exit 5\)\. It tries again in 3 minutes\.$/);
    expect(log()).toContain("reloading its launchd job failed (try 1 of 3: launchctl bootstrap exit 5)");

    // Next run, 3 minutes on: the job isn't loaded, but the watchdog unloaded it, so it loads it again (and it works).
    writeFileSync(file("watchdog.json"), JSON.stringify({ ...state(), lastReloadAt: Date.now() - 4 * MIN, lastCheckAt: Date.now() - MIN }));
    before = sb.calls().length;
    r = await sb.run(["watchdog"], { env: { ...stuck, LAUNCHCTL_GONE_STAYS: "1" } });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, `launchctl bootout ${JOB}`, `launchctl print ${JOB}`, bootstrap, `launchctl kickstart ${JOB}`]);
    expect(state()).toMatchObject({ reloads: 2, unloadedByWatchdog: false });
    expect(notices().map((n: any) => n.kind)).toEqual(["reload-failed", "reload"]);
  });

  test("launchctl doesn't answer in time: not taken for 'stopped on purpose', the next check goes on where this one was", async () => {
    assertSandboxed();
    reset();
    const downSince = Date.now() - 4 * MIN;
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince, reloads: 1, lastReloadAt: downSince, lastCheckAt: Date.now() - MIN }));
    let before = sb.calls().length;
    let r = await sb.run(["watchdog"], { env: { ...stuck, LAUNCHCTL_HANGS: "1", CKANBAN_CHILD_LIMIT_MS: "300" } });
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(newCalls(before)).toEqual([]);
    expect(state()).toMatchObject({ downSince, reloads: 1, gaveUp: false });
    expect(notices()).toEqual([]);

    before = sb.calls().length;
    r = await sb.run(["watchdog"], { env: stuck });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, ...reloadCalls()]);
    expect(state()).toMatchObject({ reloads: 2 });
  });

  test("the plist the job was loaded from is used; a missing one is never booted out", async () => {
    assertSandboxed();
    reset();
    const other = join(sb.root, "elsewhere.plist");
    writeFileSync(other, "<plist/>");
    const withPath = (p: string) => ({ ...stuck, LAUNCHCTL_PRINT_OUT: STUCK.replace("\tstate = spawn scheduled", `\tpath = ${p}\n\tstate = spawn scheduled`) });
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 4 * MIN }));
    let before = sb.calls().length;
    await sb.run(["watchdog"], { env: withPath(other) });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, ...reloadCalls(other)]);

    reset();
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 4 * MIN }));
    const gone = join(sb.root, "missing.plist");
    before = sb.calls().length;
    await sb.run(["watchdog"], { env: withPath(gone) });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, `launchctl print ${JOB}`]);
    expect(state()).toMatchObject({ reloads: 1, unloadedByWatchdog: false });
    expect(notices()[0]).toMatchObject({ kind: "reload-failed" });
    expect(notices()[0].text).toContain(`its launchd file ${gone} is missing`);
  });

  test("the port and data folder come from the daemon's plist, as the daemon reads them", async () => {
    assertSandboxed();
    reset();
    const data2 = join(sb.root, "data2");
    mkdirSync(data2, { recursive: true });
    writeFileSync(plistPath(), daemonPlist("/x/ckanban-rs", { PATH: "/usr/bin:/bin", HOME: sb.home, CKANBAN_PORT: String(fb.port), CKANBAN_HOME: data2 }));
    writeFileSync(join(data2, "watchdog.json"), JSON.stringify({ downSince: 1 }));
    // Its own env says port 9 (nothing there): it still checks the daemon's port, finds it answering, asks launchd nothing.
    const before = sb.calls().length;
    const r = await sb.run(["watchdog"], { env: { CKANBAN_PORT: "9" } });
    expect(r).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(newCalls(before)).toEqual([]);
    expect(existsSync(join(data2, "watchdog.json"))).toBe(false);

    // Port from config.json in the daemon's data folder.
    writeFileSync(plistPath(), daemonPlist("/x/ckanban-rs", { CKANBAN_HOME: data2 }));
    writeFileSync(join(data2, "config.json"), JSON.stringify({ port: fb.port }));
    const f = await sb.run(["fix"], { env: { CKANBAN_PORT: undefined } });
    expect(f.stdout).toBe(`The board is running fine at http://localhost:${fb.port}. Nothing to fix.\n`);
    rmSync(data2, { recursive: true, force: true });
  });

  test("a restart under way (fresh marker) is left alone; an old marker is ignored", async () => {
    assertSandboxed();
    reset();
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 10 * MIN }));
    writeFileSync(file("daemon-restarting"), String(Date.now() - 30_000));
    let before = sb.calls().length;
    await sb.run(["watchdog"], { env: stuck });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`]);
    expect(state().downSince ?? null).toBeNull();

    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 10 * MIN }));
    writeFileSync(file("daemon-restarting"), String(Date.now() - 5 * MIN));
    before = sb.calls().length;
    await sb.run(["watchdog"], { env: stuck });
    expect(newCalls(before)).toContain(`launchctl bootout ${JOB}`);
  });

  test("after 3 reloads it gives up with one Mac notification, then stays quiet", async () => {
    assertSandboxed();
    reset();
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 20 * MIN, reloads: 3, lastReloadAt: Date.now() - 4 * MIN }));
    let before = sb.calls().length;
    let r = await sb.run(["watchdog"], { env: stuck });
    expect(r.code).toBe(0);
    const calls = newCalls(before);
    expect(calls[0]).toBe(`launchctl print ${JOB}`);
    expect(calls).not.toContain(`launchctl bootout ${JOB}`);
    expect(calls[1]).toBe(`osascript -e display notification "The board couldn't restart itself after 3 tries. Run ckanban fix or restart your Mac." with title "ckanban"`);
    expect(state()).toMatchObject({ gaveUp: true, reloads: 3 });
    expect(notices()[0]).toMatchObject({ kind: "gave-up" });
    expect(log()).toContain("the watchdog gave up");

    before = sb.calls().length;
    r = await sb.run(["watchdog"], { env: stuck });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`]);
  });
});

describe("fix", () => {
  test("the board answers: says so, exit 0", async () => {
    assertSandboxed();
    reset();
    const r = await sb.run(["fix"], { env: { CKANBAN_PORT: String(fb.port) } });
    expect(r).toEqual({ code: 0, stdout: `The board is running fine at http://localhost:${fb.port}. Nothing to fix.\n`, stderr: "" });
  });

  test("another program has the port: says so and the way out, exit 1; a page that is no health answer counts too", async () => {
    assertSandboxed();
    const other = fakeBoard();
    const said = `Another program uses port ${other.port}, so the board can't start. Close it, or set another port in ${file("config.json")}, for example "port": 7790, then run: ckanban restart\n`;
    try {
      for (const answer of [undefined, { text: "<h1>My shop</h1>" }, { json: { ok: true } }]) {
        reset();
        other.reset(() => answer);
        const r = await sb.run(["fix"], { env: { CKANBAN_PORT: String(other.port) } });
        expect(r).toEqual({ code: 1, stdout: said, stderr: "" });
        expect(other.seen.map((x) => `${x.method} ${x.path}`)).toEqual(["GET /api/health"]);
      }
      // The every-minute watchdog asks nothing and stays quiet, as before.
      reset();
      other.reset(() => undefined);
      expect(await sb.run(["watchdog"], { env: { CKANBAN_PORT: String(other.port) } })).toEqual({ code: 0, stdout: "", stderr: "" });
      expect(other.seen).toEqual([]);
    } finally {
      other.stop();
    }
  });

  test("no answer in time, or a connection that closes: never called another program", async () => {
    assertSandboxed();
    for (const closes of [false, true]) {
      reset();
      const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: (s) => void (closes && s.end()), data() {} } });
      try {
        const r = await sb.run(["fix"], { env: { CKANBAN_PORT: String(silent.port) } });
        expect(r).toEqual({ code: 0, stdout: `The board is running fine at http://localhost:${silent.port}. Nothing to fix.\n`, stderr: "" });
      } finally {
        silent.stop(true);
      }
    }
  });

  test("sets up a missing watchdog job from the daemon's plist (never rewriting it); then leaves it be", async () => {
    assertSandboxed();
    reset();
    const daemon = daemonPlist("/opt/x/ckanban-rs", { PATH: "/a:/b", HOME: sb.home, CKANBAN_REPO: "/r" });
    writeFileSync(plistPath(), daemon);
    let before = sb.calls().length;
    let r = await sb.run(["fix"], { env: { CKANBAN_PORT: String(fb.port) } });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(newCalls(before)).toEqual(ensureCalls());
    expect(readFileSync(plistPath(), "utf8")).toBe(daemon);
    const wd = readFileSync(wdPlistPath(), "utf8");
    expect(wd).toContain("    <string>/opt/x/ckanban-rs</string>\n    <string>watchdog</string>");
    expect(wd).toContain("<key>PATH</key>\n    <string>/a:/b</string>");
    expect(wd).toContain(`<string>${file("daemon.log")}</string>`);
    expect(log()).toContain("ckanban fix: set up the watchdog job");

    // Up to date and loaded: only a print.
    before = sb.calls().length;
    r = await sb.run(["fix"], { env: { CKANBAN_PORT: String(fb.port), LAUNCHCTL_PRINT: "0" } });
    expect(newCalls(before)).toEqual([`launchctl print ${WD}`]);
    // Up to date but not loaded: loaded again, the file untouched.
    before = sb.calls().length;
    r = await sb.run(["fix"], { env: { CKANBAN_PORT: String(fb.port) } });
    expect(newCalls(before)).toEqual([`launchctl print ${WD}`, ...ensureCalls()]);
    expect(readFileSync(wdPlistPath(), "utf8")).toBe(wd);
  });

  test("stuck: reloads at once (no wait, even after giving up) and says what it did", async () => {
    assertSandboxed();
    reset();
    writeFileSync(file("watchdog.json"), JSON.stringify({ downSince: Date.now() - 20 * MIN, reloads: 3, gaveUp: true }));
    writeFileSync(file("daemon-restarting"), String(Date.now()));
    const before = sb.calls().length;
    const r = await sb.run(["fix"], { env: stuck });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, ...reloadCalls(), ...ensureCalls()]);
    expect(r.stdout).toBe(
      "The board isn't answering: macOS keeps failing to start it (last exit 78: EX_CONFIG, 41 tries). Reloading it...\n" +
        `Reloaded, but the board isn't answering yet. Check again in a minute; if it stays down, restart your Mac. Log: ${file("daemon.log")}\n`,
    );
    expect(r.code).toBe(1);
    expect(state()).toMatchObject({ gaveUp: false, reloads: 1 });
    expect(log()).toContain("ckanban fix: the board wasn't answering");
    expect(notices()[0].text).toMatch(/^On \w{3} \d{1,2} \w{3} at \d\d:\d\d the board wasn't running, so ckanban fix started it again\.$/);
  });

  test("not loaded: loads it from its plist; no plist: says to install", async () => {
    assertSandboxed();
    reset();
    let before = sb.calls().length;
    let r = await sb.run(["fix"], { env: { CKANBAN_FIX_WAIT_MS: "0" } });
    expect(r.stdout.split("\n")[0]).toBe("The board was stopped. Starting it again...");
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`, ...reloadCalls(), ...ensureCalls()]);

    rmSync(plistPath());
    before = sb.calls().length;
    r = await sb.run(["fix"]);
    expect(r).toEqual({ code: 1, stdout: "The board isn't set up to run in the background. Run: ckanban install\n", stderr: "" });
    expect(newCalls(before)).toEqual([`launchctl print ${JOB}`]);
  });
});

describe("uninstall", () => {
  test("removes the watchdog's files in the data folder", async () => {
    assertSandboxed();
    reset();
    for (const f of ["watchdog.json", "watchdog-notices.json", "daemon-restarting", "watchdog.lock"]) writeFileSync(file(f), "{}");
    const r = await sb.run(["uninstall"]);
    expect(r.code).toBe(0);
    for (const f of ["watchdog.json", "watchdog-notices.json", "daemon-restarting", "watchdog.lock"]) expect(existsSync(file(f))).toBe(false);
  });
});

describe("restart marks the restart for the watchdog", () => {
  test("restart --now writes daemon-restarting before kickstart", async () => {
    assertSandboxed();
    reset();
    const r = await sb.run(["restart", "--now"], { env: { LAUNCHCTL_PRINT: "0" } });
    expect(r.code).toBe(0);
    const at = Number(readFileSync(file("daemon-restarting"), "utf8"));
    expect(Math.abs(Date.now() - at)).toBeLessThan(MIN);
  });
});

// A throwaway launchd job in the user's own session: a test label, its plist in a temp folder, a program that exits 78.
describe.skipIf(process.platform !== "darwin" || !process.env.CKANBAN_REAL_LAUNCHD_TEST)("real launchd (opt-in)", () => {
  test("fix reloads a test job whose program exits 78, and cleans up", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-real-wd-")));
    const label = `io.ckanban.test-watchdog-${process.pid}`;
    expect(label).not.toBe("io.ckanban.daemon");
    const plist = join(dir, `${label}.plist`);
    writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>exit 78</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
`);
    const target = `gui/${UID}/${label}`;
    const lc = (...a: string[]) => Bun.spawnSync(["/bin/launchctl", ...a], { stdout: "pipe", stderr: "pipe" });
    try {
      expect(lc("bootstrap", `gui/${UID}`, plist).exitCode).toBe(0);
      await Bun.sleep(1500);
      expect(lc("print", target).stdout.toString()).toContain("last exit code = 78");
      const env: Record<string, string> = {
        PATH: "/usr/bin:/bin", HOME: process.env.HOME!, CKANBAN_HOME: dir, CKANBAN_PORT: "9", CKANBAN_LAUNCHD_LABEL: label,
        CKANBAN_LAUNCHAGENTS: dir, CKANBAN_FIX_WAIT_MS: "0", TMPDIR: tmpdir(),
      };
      const t0 = performance.now();
      const p = Bun.spawnSync([...CLI_CMD, "fix"], { env, stdout: "pipe", stderr: "pipe" });
      const ms = performance.now() - t0;
      const out = p.stdout.toString();
      console.log(`fix against a real stuck job took ${Math.round(ms)} ms:\n${out}`);
      expect(out).toContain("The board isn't answering: macOS keeps failing to start it (last exit 78");
      expect(readFileSync(join(dir, "daemon.log"), "utf8")).toContain("ckanban fix: the board wasn't answering");
      expect(lc("print", target).exitCode).toBe(0);
      // A plain watchdog run right after only waits (first seen down).
      const w = Bun.spawnSync([...CLI_CMD, "watchdog"], { env: { ...env }, stdout: "pipe", stderr: "pipe" });
      expect(w.exitCode).toBe(0);
      // fix also set up a watchdog job for the test label, pointed at the test job and folder (never the real board).
      const wdPlist = readFileSync(join(dir, `${label}.watchdog.plist`), "utf8");
      expect(wdPlist).toContain(`<key>CKANBAN_LAUNCHD_LABEL</key>\n    <string>${label}</string>`);
      expect(wdPlist).toContain(`<key>CKANBAN_HOME</key>\n    <string>${dir}</string>`);
      expect(lc("print", `${target}.watchdog`).exitCode).toBe(0);
    } finally {
      lc("bootout", `${target}.watchdog`);
      lc("bootout", target);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

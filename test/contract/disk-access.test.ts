// Outside-in contract: Full Disk Access (contracts/api.md "/api/disk-access"). macOS's log, its privacy database and
// `open` are stand-ins, so no popup, window or privacy setting of this Mac is touched. Mac only.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { phone, writeRemoteJson } from "./phone";
import { asUser } from "./user-browser";

const mac = test.skipIf(process.platform !== "darwin");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-contract-access-")));
const f = (n: string) => join(dir, n);
const executable = (n: string, text: string) => { writeFileSync(f(n), text); chmodSync(f(n), 0o755); };
const access = (on: boolean) => { rmSync(f("TCC.db"), { force: true }); writeFileSync(f("TCC.db"), "SQLite", { mode: on ? 0o600 : 0 }); };
let d: Daemon;
const info = async (of = d) => (await of.api("GET", "/api/disk-access")).data;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

beforeAll(async () => {
  access(false);
  // `log stream`: says it runs, then prints the popup's line for the board's own process once `popup` exists.
  executable("log", `#!/bin/sh
echo $$ > ${f("log.pid")}
echo "$*" > ${f("log.args")}
board=$(ps -o ppid= -p $PPID | tr -d ' ')
while [ ! -e ${f("popup")} ]; do kill -0 ${process.pid} 2>/dev/null || exit 1; sleep 0.1; done
echo "tccd[703:1] [com.apple.TCC:access] AUTHREQ_PROMPTING: msgID=1.1, service=kTCCServiceSystemPolicyAppData, subject=Sub:{/k/ckanban-rs}Resp:{TCCDProcess: identifier=io.ckanban.rs, pid=$board, auid=501, euid=501, responsible_path=/k/ckanban-rs, binary_path=/k/ckanban-rs},"
exec sleep 600
`);
  executable("open", `#!/bin/sh\necho "$*" >> ${f("opened.log")}\n`);
  d = await startDaemon({
    env: { CKANBAN_TCC_LOG_BIN: f("log"), CKANBAN_TCC_DB: f("TCC.db"), CKANBAN_OPEN_BIN: f("open") },
    before: ({ home }) => writeRemoteJson(home, true),
  });
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

mac("the popup brings the notice, the access takes it away, and Don't show again is for good", async () => {
  expect(await info()).toEqual({ supported: true, granted: false, notice: false, here: true });
  await until(async () => existsSync(f("log.pid")), 10_000);
  expect(readFileSync(f("log.args"), "utf8")).toContain("stream --style compact --predicate subsystem == \"com.apple.TCC\"");
  writeFileSync(f("popup"), "");
  await until(async () => (await info()).notice, 10_000);
  expect(JSON.parse(readFileSync(join(d.home, "disk-access.json"), "utf8"))).toEqual({ seen: true, dismissed: false });
  // Seen: the log isn't watched any more.
  const pid = Number(readFileSync(f("log.pid"), "utf8"));
  await until(async () => !alive(pid), 10_000);

  access(true);
  expect(await info()).toEqual({ supported: true, granted: true, notice: false, here: true });
  // Taken away again: the watch is back, and so is the notice after the next popup.
  access(false);
  await until(async () => (await info()).notice, 10_000);

  expect((await d.api("POST", "/api/disk-access/dismiss", {})).status).toBe(403);
  expect((await asUser(d.url, "POST", "/api/disk-access/dismiss", {})).data).toMatchObject({ notice: false });
  d.kill();
  await d.respawn();
  expect(await info()).toMatchObject({ granted: false, notice: false });
  expect(readFileSync(join(d.home, "disk-access.json"), "utf8")).toBe('{\n  "seen": true,\n  "dismissed": true\n}\n');
}, 90_000);

mac("only the user on this Mac opens its windows, and nothing they send picks a path", async () => {
  for (const r of [await d.api("POST", "/api/disk-access/open", {}), await phone(d, "POST", "/api/disk-access/open", {})]) expect(r.status).toBe(403);
  expect(existsSync(f("opened.log"))).toBe(false);
  expect((await phone(d, "GET", "/api/disk-access")).data).toMatchObject({ supported: true, here: false });
  expect((await asUser(d.url, "POST", "/api/disk-access/open", { path: "/etc/passwd" })).data).toEqual({ opened: true });
  const [finder, settings, ...rest] = readFileSync(f("opened.log"), "utf8").trim().split("\n");
  expect(finder).toMatch(/^-R \/.*ckanban-rs$/);
  expect([settings, rest]).toEqual(["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles", []]);

  // Already on: there is no file to add, so no Finder window.
  rmSync(f("opened.log"));
  access(true);
  expect((await asUser(d.url, "POST", "/api/disk-access/open", {})).data).toEqual({ opened: true });
  expect(readFileSync(f("opened.log"), "utf8").trim()).toBe(settings!);
  access(false);
}, 60_000);

mac("the watch ends with the board, also when the board is killed; a log that can't be read costs only the notice", async () => {
  rmSync(f("popup"), { force: true });
  rmSync(f("log.pid"), { force: true });
  const env = { CKANBAN_TCC_DB: f("TCC.db"), CKANBAN_TCC_LOG_BIN: f("log") };
  const [one, two] = await Promise.all([startDaemon({ env }), startDaemon({ env: { ...env, CKANBAN_TCC_LOG_BIN: f("missing") } })]);
  try {
    await until(async () => existsSync(f("log.pid")) && readFileSync(f("log.pid"), "utf8").trim() !== "", 10_000);
    const pid = Number(readFileSync(f("log.pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    process.kill(one.pid, "SIGKILL");
    await until(async () => !alive(pid), 10_000);
    expect(await info(two)).toEqual({ supported: true, granted: false, notice: false, here: true });
    access(true);
    expect(await info(two)).toMatchObject({ granted: true });
  } finally {
    await Promise.all([one.stop(), two.stop()]);
  }
}, 90_000);

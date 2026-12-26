// `bun run practice-board` (scripts/practice-board.ts): each scene starts with its tickets, inside its own folder only,
// two at once, and nothing is left after a normal stop or a kill -9. It gets its server like `bun run test`: a ready one
// while rust/ is unchanged, else a build of what changed.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { rustc } from "../../scripts/test-server";
import { DAEMON_CMD, until } from "./daemon";

const REPO = resolve(import.meta.dir, "..", "..");
const started: { kill(signal?: number | NodeJS.Signals): void }[] = [];
afterEach(() => {
  for (const p of started.splice(0)) p.kill();
});

type Env = Record<string, string | undefined>;
function run(args: string[], cwd = REPO, env: Env = {}) {
  const p = Bun.spawn([process.execPath, "scripts/practice-board.ts", ...args], {
    cwd, stdout: "pipe", stderr: "pipe",
    // The caller's own board settings must not matter.
    env: { ...process.env, PRACTICE_BOARD_NO_PAGE: "1", CKANBAN_HOME: join(homedir(), ".claude-kanban"), CKANBAN_PORT: "7777", ...env },
  });
  started.push(p);
  return p;
}

async function start(scene: string, cwd = REPO, env: Env = {}) {
  const p = run([scene], cwd, env);
  let out = "";
  for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream() as any) as any as AsyncIterable<string>) {
    out += chunk;
    if (out.includes("Stop it with")) break;
  }
  const url = /^Practice board: (http:\/\/127\.0\.0\.1:\d+\/)$/m.exec(out)?.[1];
  if (!url) throw new Error(`no address in: ${out}${await new Response(p.stderr).text()}`);
  const get = async (path: string, init?: RequestInit): Promise<any> => (await fetch(url + path, init)).json();
  const [board] = await get("api/profiles");
  const root = /^(.*\/ckanban-practice-[^/]+)\//.exec(board.path)?.[1];
  if (!root) throw new Error(`the project folder is ${board.path}`);
  return { p, url, get, root, board, out };
}

const gone = (b: { root: string; url: string }) => until(async () => !existsSync(b.root) && !(await fetch(b.url).then(() => true, () => false)), 30_000, `${b.root} and its server to go`);

test("no scene, a wrong one or a path: lists the scenes and starts nothing", async () => {
  for (const args of [[], ["nope"], ["mixed", REPO]]) {
    const p = run(args);
    expect(await p.exited).toBe(2);
    const err = await new Response(p.stderr).text();
    for (const s of ["mixed", "feature", "huddle"]) expect(err).toContain(`  ${s}`);
  }
});

test("two scenes at once, each in its own folder; SIGTERM leaves nothing", async () => {
  const [mixed, huddle] = await Promise.all([start("mixed"), start("huddle")]);
  expect(mixed.root).not.toBe(huddle.root);
  const { tickets } = await mixed.get(`api/profiles/${mixed.board.slug}/tickets?scope=list`);
  await until(async () => (await mixed.get(`api/profiles/${mixed.board.slug}/tickets?scope=list`)).tickets.filter((t: any) => t.running).length === 3, 20_000, "the sample runs");
  for (const s of ["backlog", "review"]) expect(tickets.some((t: any) => t.status === s)).toBe(true);
  const [room] = await huddle.get(`api/profiles/${huddle.board.slug}/huddles?open=1`);
  expect(room).toMatchObject({ status: "live", findings: [{ status: "open" }] });

  // On a Mac the server can't write outside its folder, whatever it is asked to do.
  if (existsSync("/usr/bin/sandbox-exec") && Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]).exitCode === 0) {
    const outside = join(realpathSync(REPO), `.practice-probe-${process.pid}`);
    const inside = join(mixed.root, "probe");
    const post = (path: string, body: unknown) => mixed.get(`api/profiles/${mixed.board.slug}/jobs${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const job = await post("", { name: "Probe", at: "2099-01-02 09:30", action: { kind: "command", command: `touch '${outside}'; touch '${inside}'` } });
    await post(`/${job.id}/run`, {});
    try {
      await until(() => existsSync(inside), 15_000, "the probe");
      expect(existsSync(outside)).toBe(false);
    } finally {
      rmSync(outside, { force: true });
    }
  }

  mixed.p.kill("SIGTERM");
  huddle.p.kill("SIGINT");
  expect(await Promise.all([mixed.p.exited, huddle.p.exited])).toEqual([0, 0]);
  await Promise.all([gone(mixed), gone(huddle)]);
}, 90_000);

test("a message sent there can be rewound to, and the reply stays in the chat", async () => {
  const b = await start("mixed");
  const at = `api/profiles/${b.board.slug}/tickets`;
  const post = (path: string, body: unknown) => b.get(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const { id } = await post(at, { title: "Bread labels", body: "Make them.", status: "ready", mode: "auto" });
  const idle = () => until(async () => { const t = await b.get(`${at}/${id}`); return t.outcome && !t.running; }, 20_000, "the reply");
  await idle();
  await post(`${at}/${id}/chat`, { text: "Make them blue" });
  const chat = await until(async () => {
    const { entries } = await b.get(`${at}/${id}/conversation?limit=50`);
    const i = entries.findIndex((e: any) => e.text === "Make them blue");
    return i >= 0 && entries.slice(i).some((e: any) => e.role === "assistant" && e.kind === "text") && entries.slice(i);
  }, 20_000, "the message and its reply");
  await idle();
  expect((await b.get(`${at}/${id}/rewind?uuid=${chat[0].uuid}`))).toMatchObject({ blocked: null });
  b.p.kill("SIGTERM");
  await gone(b);
}, 90_000);

test("a kill -9 leaves nothing either", async () => {
  const b = await start("feature");
  const { tickets } = await b.get(`api/profiles/${b.board.slug}/tickets?scope=list&tool=1`);
  expect(tickets.filter((t: any) => t.tool).length).toBeGreaterThanOrEqual(4);
  b.p.kill("SIGKILL");
  await gone(b);
}, 90_000);

/**
 * A copy of the project with a small rust/ of its own, committed, and no server built yet. Its cargo (CARGO) notes each
 * call and "builds" the server these tests run with; `broken` makes it fail.
 */
function copy() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ck-practice-copy-")));
  for (const d of ["scripts", "test/contract", "test/fixtures"]) cpSync(join(REPO, d), join(dir, d), { recursive: true, filter: (f) => !f.includes("/golden") });
  mkdirSync(join(dir, "rust", "src"), { recursive: true });
  writeFileSync(join(dir, "rust", "Cargo.toml"), `[package]\nname = "ckanban-rs"\n`);
  writeFileSync(join(dir, "rust", "src", "main.rs"), "// v1\n");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\nrust/target/\n/cargo*\n/cache/\n/seeds/\n");
  const cargo = join(dir, "cargo");
  writeFileSync(cargo, `#!/bin/sh\necho build >> '${dir}/cargo-calls'\n[ -e '${dir}/cargo-broken' ] && { echo 'error: no good' >&2; exit 101; }\nmkdir -p target/debug\ncp -c '${DAEMON_CMD[0]}' target/debug/ckanban-rs 2>/dev/null || cp '${DAEMON_CMD[0]}' target/debug/ckanban-rs\n`);
  chmodSync(cargo, 0o755);
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.email=t@example.com", "-c", "user.name=T", "-c", "commit.gpgsign=false", "commit", "-qm", "init"]]) {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
  const env: Env = { CARGO: cargo, CKANBAN_TEST_BIN_CACHE: join(dir, "cache"), CKANBAN_TEST_BUILD_SEED: join(dir, "seeds"), CKANBAN_CONTRACT_DAEMON: undefined, CKANBAN_CONTRACT_CLI: undefined };
  const builds = () => (existsSync(join(dir, "cargo-calls")) ? readFileSync(join(dir, "cargo-calls"), "utf8").trim().split("\n").length : 0);
  return { dir, env, builds, broken: join(dir, "cargo-broken") };
}
async function stop(b: Awaited<ReturnType<typeof start>>) {
  b.p.kill("SIGTERM");
  expect(await b.p.exited).toBe(0);
  await gone(b);
}

test.skipIf(!rustc(REPO))("gets its own server: builds only what isn't ready, also for two started at once", async () => {
  const c = copy();
  try {
    await stop(await start("feature", c.dir, c.env));
    expect(c.builds()).toBe(1);

    // rust/ unchanged and no build folder: the ready server, without a build.
    rmSync(join(c.dir, "rust", "target"), { recursive: true });
    const two = await Promise.all([start("feature", c.dir, c.env), start("mixed", c.dir, c.env)]);
    expect(two[0].root).not.toBe(two[1].root);
    await Promise.all(two.map(stop));
    expect(c.builds()).toBe(1);
    expect(existsSync(join(c.dir, "rust", "target"))).toBe(false);
    // Nothing piles up in the copy, however often a board starts.
    expect(readdirSync(join(c.dir, "node_modules", ".cache", "ckanban-rs"))).toEqual(["ckanban-rs"]);

    // An edit in rust/ is built, never the ready server from before it.
    writeFileSync(join(c.dir, "rust", "src", "main.rs"), "// v2\n");
    await stop(await start("feature", c.dir, c.env));
    expect(c.builds()).toBe(2);

    // A test run's server is used as it is.
    await stop(await start("feature", c.dir, { ...c.env, CKANBAN_CONTRACT_DAEMON: JSON.stringify(DAEMON_CMD) }));
    expect(c.builds()).toBe(2);
  } finally {
    rmSync(c.dir, { recursive: true, force: true });
  }
}, 120_000);

test("no page: says so before it builds; a failed build or no cargo: a plain message", async () => {
  const c = copy();
  const fails = async (env: Env) => {
    const p = run(["mixed"], c.dir, { ...c.env, ...env });
    const [code, err] = [await p.exited, await new Response(p.stderr).text()];
    expect(code).toBe(1);
    return err;
  };
  try {
    expect(await fails({ PRACTICE_BOARD_NO_PAGE: undefined })).toContain("bun run build:web");
    expect(c.builds()).toBe(0);
    writeFileSync(c.broken, "");
    expect(await fails({})).toContain("The practice board didn't start: its server couldn't be built");
    expect(await fails({ CARGO: join(c.dir, "no-cargo") })).toContain("The practice board didn't start: its server couldn't be built");
  } finally {
    rmSync(c.dir, { recursive: true, force: true });
  }
}, 60_000);

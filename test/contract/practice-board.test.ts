// `bun run practice-board` (scripts/practice-board.ts): each scene starts with its tickets, inside its own folder only,
// two at once, and nothing is left after a normal stop or a kill -9.
import { afterEach, expect, test } from "bun:test";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { until } from "./daemon";

const REPO = resolve(import.meta.dir, "..", "..");
const started: { kill(signal?: number | NodeJS.Signals): void }[] = [];
afterEach(() => {
  for (const p of started.splice(0)) p.kill();
});

function run(args: string[]) {
  const p = Bun.spawn([process.execPath, "scripts/practice-board.ts", ...args], {
    cwd: REPO, stdout: "pipe", stderr: "pipe",
    // The caller's own board settings must not matter.
    env: { ...process.env, PRACTICE_BOARD_NO_PAGE: "1", CKANBAN_HOME: join(homedir(), ".claude-kanban"), CKANBAN_PORT: "7777" },
  });
  started.push(p);
  return p;
}

async function start(scene: string) {
  const p = run([scene]);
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
  return { p, url, get, root, board };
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

test("a kill -9 leaves nothing either", async () => {
  const b = await start("feature");
  const { tickets } = await b.get(`api/profiles/${b.board.slug}/tickets?scope=list&tool=1`);
  expect(tickets.filter((t: any) => t.tool).length).toBeGreaterThanOrEqual(4);
  b.p.kill("SIGKILL");
  await gone(b);
}, 90_000);

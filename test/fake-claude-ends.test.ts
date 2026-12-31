// The stand-in `claude` (test/fixtures/fake-claude.ts) never outlives its test: one that waited for a file in a deleted
// folder, or whose board was killed, once went on for days.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const FAKE = resolve(import.meta.dir, "fixtures", "fake-claude.ts");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function ends(pid: number) {
  for (let i = 0; i < 100 && alive(pid); i++) await Bun.sleep(50);
  if (!alive(pid)) return true;
  process.kill(pid, "SIGKILL");
  return false;
}

/** A side call that waits for a file in `waits`; its shell parent, and its own process id. */
async function waiting() {
  const dir = mkdtempSync(join(tmpdir(), "ck-fake-ends-")), waits = join(dir, "waits");
  mkdirSync(waits);
  const picks = join(dir, "side.json"), args = join(dir, "args.jsonl");
  writeFileSync(picks, JSON.stringify([{ match: [], waitFile: join(waits, "go") }]));
  const parent = Bun.spawn(["/bin/sh", "-c", `"${process.execPath}" "${FAKE}" -p --output-format json </dev/null & echo $!; wait`], {
    cwd: dir, stdout: "pipe", stderr: "ignore",
    env: { PATH: process.env.PATH!, FAKE_SIDE_JSON: "1", FAKE_SIDE_FILE: picks, FAKE_ARGS_FILE: args, FAKE_ARGS_SIDE: "1" },
  });
  const pid = Number(new TextDecoder().decode((await parent.stdout.getReader().read()).value));
  // Recorded right before it starts to wait.
  for (let i = 0; i < 200 && !(await Bun.file(args).exists()); i++) await Bun.sleep(50);
  await Bun.sleep(200);
  expect(alive(pid)).toBe(true);
  return { dir, waits, parent, pid };
}

test("it ends when the folder it waits in is deleted", async () => {
  const w = await waiting();
  rmSync(w.waits, { recursive: true });
  expect(await ends(w.pid)).toBe(true);
  rmSync(w.dir, { recursive: true, force: true });
});

test("it ends when what started it is killed", async () => {
  const w = await waiting();
  w.parent.kill("SIGKILL");
  expect(await ends(w.pid)).toBe(true);
  rmSync(w.dir, { recursive: true, force: true });
});

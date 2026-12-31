// `terminalOpen` in a TicketView: a ticket whose conversation a terminal has open (`claude --resume <id>`) shows as
// open within a few seconds, and stops when that process ends; the board's own headless lines (`claude -p`) never
// count. The daemon reads the process list itself (rust/board/crates/browsers/src/browsers/procs.rs), so these are real processes
// on this machine, started through a script named `claude`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, until, type Daemon } from "./daemon";

const SLUG = "terms";
const OPEN = { id: "t_20261212_term", session: "bbbbbbbb-1111-4111-8111-00000000t0p1" };
const HEADLESS = { id: "t_20261212_head", session: "bbbbbbbb-2222-4222-8222-00000000t0p2" };

let d: Daemon;
// A `claude` that only waits (until this test process is gone): its command line is what `ps` would show for a terminal's `claude --resume <id>`.
const bin = mkdtempSync(join(tmpdir(), "ck-contract-terminal-"));
const claude = join(bin, "claude");
writeFileSync(claude, `#!/bin/sh\nwhile kill -0 ${process.pid} 2>/dev/null; do sleep 1; done\n`);
chmodSync(claude, 0o755);
const procs: { kill(): void }[] = [];

beforeAll(async () => {
  d = await startDaemon({
    before: ({ home, project }) => {
      const board = join(home, "profiles", SLUG);
      mkdirSync(board, { recursive: true });
      writeFileSync(join(board, "profile.json"), JSON.stringify({ name: "Terms", slug: SLUG, path: project, createdAt: "2026-12-12T09:00:00.000Z" }, null, 2) + "\n");
      [OPEN, HEADLESS].forEach((t, i) => {
        const dir = join(board, "tickets", t.id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "ticket.md"), `---\nid: ${t.id}\ntitle: T${i}\nstatus: review\norder: ${i + 1}\nsessionId: ${t.session}\ncreatedAt: 2026-12-12T09:00:00.000Z\nupdatedAt: 2026-12-12T09:00:00.000Z\n---\nAbout it.\n`);
      });
    },
  });
}, 60_000);

afterAll(async () => {
  for (const p of procs) p.kill();
  await d?.stop();
}, 30_000);

const open = async (id: string) => (await d.api("GET", `/api/profiles/${SLUG}/tickets/${id}`)).data.terminalOpen;

test("a terminal's `claude --resume <id>` marks its ticket open, and closing it clears it; `claude -p` never does", async () => {
  expect(await open(OPEN.id)).toBe(false);
  const headless = Bun.spawn(["/bin/sh", claude, "-p", "--resume", HEADLESS.session], { stdout: "ignore", stderr: "ignore" });
  const term = Bun.spawn(["/bin/sh", claude, "--resume", OPEN.session], { stdout: "ignore", stderr: "ignore" });
  procs.push(headless, term);
  // The watcher polls every 3 seconds.
  await until(async () => (await open(OPEN.id)) === true, 15_000, "the ticket shows as open in a terminal");
  expect(await open(HEADLESS.id)).toBe(false);
  term.kill();
  await term.exited;
  await until(async () => (await open(OPEN.id)) === false, 15_000, "the ticket stops showing once the terminal closes");
  expect(await open(HEADLESS.id)).toBe(false);
}, 45_000);

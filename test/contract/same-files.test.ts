// Outside-in contract: "Same files as N tickets" (`sameFiles` on a ticket's view). Tickets in In Progress or Review
// whose copies of the folder change the same files see each other; a Done ticket, a card changing other files and a
// task under a main ticket don't. See contracts/api.md (Tickets, `sameFiles`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { events, sh, view } from "./runs";

let d: Daemon;
const SLUG = "same";
const P = `/api/profiles/${SLUG}`;

beforeAll(async () => {
  d = await startDaemon({
    before: ({ project }) => {
      sh(["git", "init", "-q", "-b", "main"], project);
      writeFileSync(join(project, "shared.ts"), "one\n");
      writeFileSync(join(project, "other.ts"), "one\n");
      sh(["git", "add", "."], project);
      sh(["git", "commit", "-qm", "start"], project);
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Same", path: d.project })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
}, 30_000);

const ticketFile = (id: string) => join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");

/** A copy of the project on its own branch, with `files` changed (committed when `commit`). */
function copyWith(name: string, files: string[], commit: boolean): string {
  const dir = join(dirname(d.project), "copies", name);
  mkdirSync(dirname(dir), { recursive: true });
  sh(["git", "worktree", "add", "-q", "-b", `ck/${name}`, dir], d.project);
  for (const f of files) writeFileSync(join(dir, f), `${name}\n`);
  if (commit) sh(["git", "commit", "-qam", name], dir);
  return dir;
}

/** Sets fields in a ticket file's front matter (with the daemon stopped). */
function setFields(id: string, fields: Record<string, string>) {
  let text = readFileSync(ticketFile(id), "utf8");
  for (const [k, v] of Object.entries(fields)) {
    const line = new RegExp(`^${k}: .*$`, "m");
    text = line.test(text) ? text.replace(line, `${k}: ${v}`) : text.replace(/^---\n/, `---\n${k}: ${v}\n`);
  }
  writeFileSync(ticketFile(id), text);
}

describe("same files", () => {
  test("active copies changing one file carry sameFiles; others carry null", async () => {
    const make = async (title: string, extra: Record<string, unknown> = {}) => (await d.api("POST", `${P}/tickets`, { title, ...extra })).data;
    const a = await make("Alpha");
    const b = await make("Beta");
    const c = await make("Gamma");
    const done = await make("Finished");
    const main = await make("Feature");
    const task = await make("Task");
    d.kill("SIGTERM");
    await d.exited();
    // Copies: Alpha commits shared.ts, Beta edits it without committing, Gamma changes another file, the Done ticket
    // and the feature's task also change shared.ts.
    setFields(a.id, { status: "review", worktree: copyWith("a", ["shared.ts"], true) });
    setFields(b.id, { status: "review", worktree: copyWith("b", ["shared.ts", "other.ts"], false) });
    setFields(c.id, { status: "review", worktree: copyWith("c", ["new.ts"], false) });
    setFields(done.id, { status: "done", worktree: copyWith("d", ["shared.ts"], true) });
    setFields(main.id, { status: "review", main: "true", worktree: copyWith("m", ["README.md"], true) });
    setFields(task.id, { status: "review", parentId: main.id, tool: "true", main: "false", worktree: copyWith("t", ["shared.ts"], true) });
    // The board reads the files at its next start, and the background pass looks at the copies then.
    await d.respawn();

    const alpha = await until(async () => (await view(d, SLUG, a.id)).sameFiles, 20_000, "Alpha's sameFiles");
    expect(alpha).toEqual({ others: [{ id: b.id, title: "Beta", status: "review", files: ["shared.ts"], moreFiles: 0 }] });
    expect((await view(d, SLUG, b.id)).sameFiles).toEqual({ others: [{ id: a.id, title: "Alpha", status: "review", files: ["shared.ts"], moreFiles: 0 }] });
    for (const id of [c.id, done.id, main.id, task.id]) expect((await view(d, SLUG, id)).sameFiles).toBeNull();

    // Beta moves to Done: Alpha's warning goes at once in its view, and the background pass looks again soon (well
    // before its once-a-minute round), sending Alpha's card so an open board drops the chip.
    const feed = await events(d);
    try {
      expect((await d.api("PATCH", `${P}/tickets/${b.id}`, { status: "done" })).status).toBe(200);
      expect((await view(d, SLUG, a.id)).sameFiles).toBeNull();
      await until(() => feed.all.some((e) => e.type === "ticket.updated" && e.profile === SLUG && e.ticket?.id === a.id), 25_000, "Alpha's card sent again");
      expect((await view(d, SLUG, a.id)).sameFiles).toBeNull();
    } finally {
      feed.close();
    }
  }, 90_000);
});

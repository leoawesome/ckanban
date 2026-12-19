// Outside-in contract: "Same files as N tickets" (`sameFiles` on a ticket's view), for a board's one shared folder only.
// Two runs editing a plain folder (no version history) at the same time that have edited one file see each other, with
// `inFolder: true`; a run editing other files doesn't, and the warning goes once one of the runs ends. Copies of the
// folder (a board with version history) never get it: the AI fits their changes together when it lands them. See
// contracts/api.md (Tickets, `sameFiles`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startAgentDaemon as startDaemon } from "./huddle-bots";
import { events, running, Scripts, scriptDir, settled, sh, view } from "./runs";

let d: Daemon;
let s: Scripts;
let root: string;
const GIT = "same";
const PLAIN = "same-plain";
const T = (slug: string) => `/api/profiles/${slug}/tickets`;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ck-contract-same-"));
  s = new Scripts(scriptDir(root));
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir },
    before: ({ project }) => {
      sh(["git", "init", "-q", "-b", "main"], project);
      sh(["git", "config", "user.name", "Contract"], project);
      sh(["git", "config", "user.email", "contract@example.com"], project);
      writeFileSync(join(project, "shared.ts"), "one\n");
      writeFileSync(join(project, "other.ts"), "one\n");
      sh(["git", "add", "."], project);
      sh(["git", "commit", "-qm", "start"], project);
    },
  });
  expect((await d.api("POST", "/api/profiles", { name: "Same", path: d.project })).status).toBe(201);
  const plain = join(root, "plain");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, "shared.ts"), "one\n");
  expect((await d.api("POST", "/api/profiles", { name: "Same plain", path: plain, workspace: "folder" })).status).toBe(201);
}, 60_000);

afterAll(async () => {
  await d?.stop();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

const ticketFile = (id: string) => join(d.home, "profiles", GIT, "tickets", id, "ticket.md");

/** A copy of the project on its own branch, with `files` changed and committed. */
function copyWith(name: string, files: string[]): string {
  const dir = join(dirname(d.project), "copies", name);
  mkdirSync(dirname(dir), { recursive: true });
  sh(["git", "worktree", "add", "-q", "-b", `ck/${name}`, dir], d.project);
  for (const f of files) writeFileSync(join(dir, f), `${name}\n`);
  sh(["git", "commit", "-qam", name], dir);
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
  test("runs editing one shared folder carry sameFiles with inFolder; copies never do", async () => {
    // Two active copies on the version-history board changing one file: no warning.
    const a = (await d.api("POST", T(GIT), { title: "Alpha" })).data;
    const b = (await d.api("POST", T(GIT), { title: "Beta" })).data;
    d.kill("SIGTERM");
    await d.exited();
    setFields(a.id, { status: "review", worktree: copyWith("a", ["shared.ts"]) });
    setFields(b.id, { status: "review", worktree: copyWith("b", ["shared.ts", "other.ts"]) });
    await d.respawn();

    // One feature whose four tasks edit the plain folder in place: two write shared.ts, one another file (each waits
    // for its gate), and a quick one ends at once (the board looks again a few seconds after a run ends, else once a
    // minute). Tasks of one feature count on their own here: they all write into one folder.
    const gates = [s.gate("one"), s.gate("two"), s.gate("three")];
    const task = (title: string, name: string, writes: Record<string, string>, gate?: string) =>
      ({ method: "POST", path: T(PLAIN), body: { title, body: `## Objective\n${title}. ${s.set(name, [gate ? { writes, waitFile: gate } : { writes }])}`, kind: "build" } });
    const plan = s.set("plan", [{
      calls: [
        task("One", "one", { "shared.ts": "one\n" }, gates[0].file),
        task("Two", "two", { "shared.ts": "two\n", "b.ts": "two\n" }, gates[1].file),
        task("Three", "three", { "c.ts": "three\n" }, gates[2].file),
      ],
      summary: "Started them.",
    }]);
    const feature = await d.api("POST", T(PLAIN), { title: "Feature", body: `Plan it. ${plan}`, status: "ready", mode: "auto" });
    expect(feature.status).toBe(201);
    await until(() => (s.out("plan").length === 3 ? true : null), 30_000, "the feature's tasks");
    const [one, two, three] = s.out("plan").map((o) => o.data);
    for (const t of [one, two, three]) await running(d, PLAIN, t.id);
    try {
      expect((await d.api("POST", T(PLAIN), { title: "Quick", body: `Plan it. ${s.set("quickplan", [{ calls: [task("Quick", "quick", {})], summary: "ok" }])}`, status: "ready", mode: "auto" })).status).toBe(201);
      await until(() => (s.out("quickplan").length === 1 ? true : null), 30_000, "the quick task");
      await settled(d, PLAIN, s.out("quickplan")[0].data.id, (x) => !x.running && x.status !== "ready" && x.status !== "in_progress");
      // The pass looks at the boards oldest first (by createdAt), so the copies board comes before the plain one: the
      // pass that puts the warning on One has already looked at the copies board.
      const boards = (await d.api("GET", "/api/profiles")).data.map((p: any) => ({ slug: p.slug, createdAt: p.createdAt }));
      const [g, p] = [boards.find((b: any) => b.slug === GIT), boards.find((b: any) => b.slug === PLAIN)];
      expect(g.createdAt < p.createdAt).toBe(true);
      const first = await until(async () => (await view(d, PLAIN, one.id)).sameFiles, 30_000, "One's sameFiles");
      expect(first).toEqual({ others: [{ id: two.id, title: "Two", status: "in_progress", files: ["shared.ts"], moreFiles: 0, inFolder: true }] });
      expect((await view(d, PLAIN, two.id)).sameFiles).toEqual({ others: [{ id: one.id, title: "One", status: "in_progress", files: ["shared.ts"], moreFiles: 0, inFolder: true }] });
      expect((await view(d, PLAIN, three.id)).sameFiles).toBeNull();
      // The copies board was looked at in the same passes: still nothing.
      for (const id of [a.id, b.id]) expect((await view(d, GIT, id)).sameFiles).toBeNull();

      // Two's run ends: the pass after it drops the warning on One and sends One's card again, so an open board drops
      // the chip.
      const feed = await events(d);
      try {
        gates[1].release();
        await settled(d, PLAIN, two.id, (x) => !x.running);
        await until(async () => ((await view(d, PLAIN, one.id)).sameFiles === null ? true : null), 30_000, "One's warning to go");
        await until(() => feed.all.some((e) => e.type === "ticket.updated" && e.profile === PLAIN && e.ticket?.id === one.id), 25_000, "One's card sent again");
      } finally {
        feed.close();
      }
      for (const id of [a.id, b.id]) expect((await view(d, GIT, id)).sameFiles).toBeNull();
    } finally {
      gates[0].release();
      gates[1].release();
      gates[2].release();
    }
  }, 120_000);
});

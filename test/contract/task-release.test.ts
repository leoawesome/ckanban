// Outside-in contract: a task let go from its plan (PATCH `parentId: null`) becomes a normal ticket, its task mark
// (`tool`) cleared in the same write; a ticket file with `tool: true` and no parent (released before that rule) loads
// as a normal ticket without the file being written; a real task (parent by `parentId` or `partOf`) keeps its mark.
// See contracts/data-files.md ("Load-time migration") and contracts/api.md (PATCH `parentId: null`).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Daemon, startDaemon } from "./daemon";
import { parseTicketFile } from "./files";

const SLUG = "release";
const P = `/api/profiles/${SLUG}`;
const MAIN = "t_20261201_main";
const TASK = "t_20261201_task";
const STRAY = "t_20261201_stry";
const FEAT = "t_20261201_feat";
const PLAIN = "t_20261201_plai";
const OTHER = "t_20261201_othr";
const MOVER = "t_20261201_movr";

function ticket(home: string, id: string, f: Record<string, unknown>): void {
  const dir = join(home, "profiles", SLUG, "tickets", id);
  mkdirSync(dir, { recursive: true });
  const meta: Record<string, unknown> = {
    id, title: `Ticket ${id}`, status: "backlog", mode: "auto", order: 1, sessionId: null, worktree: null, runCount: 0,
    parentChecked: true, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", ...f,
  };
  const yaml = Object.entries(meta).map(([k, v]) => `${k}: ${typeof v === "string" ? JSON.stringify(v) : String(v)}`).join("\n");
  writeFileSync(join(dir, "ticket.md"), `---\n${yaml}\n---\n`);
}

function seed(home: string, project: string): void {
  mkdirSync(join(home, "profiles", SLUG), { recursive: true });
  // The board's folder doesn't exist, so no run starts.
  writeFileSync(join(home, "profiles", SLUG, "profile.json"), JSON.stringify({ name: "Release", slug: SLUG, path: join(project, "gone"), baseBranch: "", model: null, createdAt: "2026-10-01T00:00:00.000Z" }, null, 2) + "\n");
  ticket(home, MAIN, { title: "The feature", mode: "interview", main: true });
  ticket(home, TASK, { title: "A task", tool: true, kind: "build", parentId: MAIN, planKey: "a" });
  ticket(home, STRAY, { title: "Released before the rule", tool: true, kind: "build", parentId: null });
  ticket(home, FEAT, { title: "A task in a feature", tool: true, kind: "build", partOf: MAIN });
  ticket(home, PLAIN, { title: "Plain" });
  ticket(home, OTHER, { title: "Another feature", mode: "interview", main: true });
  ticket(home, MOVER, { title: "A task moved to another feature", tool: true, kind: "build", parentId: MAIN });
}

let d: Daemon;
beforeAll(async () => {
  d = await startDaemon({ before: ({ home, project }) => seed(home, project) });
}, 60_000);
afterAll(async () => {
  await d?.stop();
}, 30_000);

const file = (id: string) => join(d.home, "profiles", SLUG, "tickets", id, "ticket.md");
const meta = (id: string) => parseTicketFile(readFileSync(file(id), "utf8")).meta;
const get = async (id: string) => (await d.api("GET", `${P}/tickets/${id}`)).data;
/** The board's list without tool tickets (`scope=list` leaves tasks out unless `tool=1`). */
const plainList = async () => (await d.api("GET", `${P}/tickets?scope=list`)).data.tickets.map((t: any) => t.id);

describe("task mark and parent", () => {
  test("a ticket file with tool: true and no parent reads as a normal ticket, and the file isn't written", async () => {
    const before = statSync(file(STRAY)).mtimeMs;
    const t = await get(STRAY);
    expect(t.id).toBe(STRAY);
    expect(t.tool).toBeUndefined();
    expect(await plainList()).toContain(STRAY);
    expect(statSync(file(STRAY)).mtimeMs).toBe(before);
    expect(meta(STRAY).tool).toBe(true);
  });

  test("real tasks keep the mark: a plan's task and a task hanging on its feature by partOf", async () => {
    expect((await get(TASK)).tool).toBe(true);
    expect((await get(FEAT)).tool).toBe(true);
    const listed = await plainList();
    expect(listed).not.toContain(TASK);
    expect(listed).not.toContain(FEAT);
  });

  test("letting a task go from its plan clears its mark in the same write", async () => {
    const r = await d.api("PATCH", `${P}/tickets/${TASK}`, { parentId: null });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ id: TASK, parentId: null, planKey: null, dependsOn: [] });
    expect(r.data.tool).toBeFalsy();
    expect(meta(TASK)).toMatchObject({ parentId: null, tool: null });
    expect((await get(TASK)).tool).toBeFalsy();
    expect(await plainList()).toContain(TASK);
    // A normal ticket now: it can go to Planning like any other.
    const moved = await d.api("PATCH", `${P}/tickets/${TASK}`, { status: "planning" });
    expect(moved.status).toBe(200);
    expect(moved.data).toMatchObject({ status: "planning" });
  });

  test("the stray mark goes from the file at the ticket's next save; other tickets are untouched", async () => {
    const r = await d.api("PATCH", `${P}/tickets/${STRAY}`, { title: "Released, renamed" });
    expect(r.status).toBe(200);
    expect(meta(STRAY).tool).toBeUndefined();
    expect(meta(STRAY).title).toBe("Released, renamed");
    expect(meta(FEAT).tool).toBe(true);
    expect(meta(PLAIN).tool).toBeUndefined();
  });

  test("moving a plan's task into another feature keeps it a task", async () => {
    const r = await d.api("PATCH", `${P}/tickets/${MOVER}`, { partOf: OTHER });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ id: MOVER, partOf: OTHER, tool: true });
    expect(r.data.parentId).toBeFalsy();
    expect(meta(MOVER)).toMatchObject({ partOf: OTHER, tool: true });
  });
});

// Outside-in contract: deleting a shared teammate (contracts/api.md "Deleting a teammate"). It leaves every board, its
// jobs and desks go to others, old work keeps its name, and Undo brings it back.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { defaultId, startRoomDaemon } from "./huddle-bots";
import { Scripts, scriptDir, settled, view } from "./runs";
import { startMcp } from "./mcp";
import { schemaProblems } from "./schema";

const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-shared-"))));
const P = (slug: string) => `/api/profiles/${slug}`;
const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
const write = (f: string, v: unknown) => writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);

let d: Daemon;
const index = () => join(d.home, "bots-v1/active/index.json");
const record = (id: string) => join(d.home, "teammates-deleted", `${id}.json`);
const records = () => (existsSync(join(d.home, "teammates-deleted")) ? readdirSync(join(d.home, "teammates-deleted")) : []);
beforeAll(async () => {
  d = await startRoomDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300" } });
  for (const slug of ["one", "two"]) {
    const path = join(d.project, slug);
    mkdirSync(path, { recursive: true });
    expect((await d.api("POST", "/api/profiles", { name: slug[0].toUpperCase() + slug.slice(1), path })).status).toBe(201);
  }
}, 90_000);
afterAll(async () => { await d?.stop(); }, 30_000);

const ok = async (m: string, path: string, body?: unknown, status = 200) => {
  const r = await d.api(m, path, body);
  if (r.status !== status) throw new Error(`${m} ${path}: ${r.status} ${r.text}`);
  return r.data;
};
const team = (slug = "one") => ok("GET", `${P(slug)}/teammates`);
const mate = (v: any, id: string) => v.teammates.find((t: any) => t.name === id);
const old = (v: any, id: string) => v.legacyOwners.find((t: any) => t.name === id);
const add = async (name: string, more: object = {}) =>
  (await ok("POST", `${P("one")}/teammates/create`, { name, provider: "claude", scope: "global", ...more }, 201)).teammate.name as string;
const manage = async (action: string, name: string, more: object = {}) =>
  ok("POST", `${P("one")}/teammates/manage`, { action, scope: "global", name, revision: (await team()).coreRevision, ...more });
const handover = (id: string, slug = "one") => ok("GET", `${P(slug)}/teammates/${id}/handover`);
const del = (id: string, body: object = {}, slug = "one") => d.api("POST", `${P(slug)}/teammates/${id}/delete`, body);
const undo = (id: string) => d.api("POST", `${P("one")}/teammates/undo-delete`, { id });
const ticket = (slug: string, more: object) => ok("POST", `${P(slug)}/tickets`, { title: "A desk", body: "x", mode: "auto", status: "backlog", ...more }, 201);
const schedule = (slug: string, teammate: string) =>
  ok("POST", `${P(slug)}/schedules`, { name: "Weekly look", title: "Look", body: "x", cron: "0 9 * * 1", teammate }, 201);
const scheduleOf = async (slug: string, id: string) => (await ok("GET", `${P(slug)}/schedules`)).find((x: any) => x.id === id).teammate;
const keys = (h: any) => [...h.jobs, ...h.desks].map((i: any) => i.key).sort();
const suggested = (h: any) => Object.fromEntries([...h.jobs, ...h.desks].map((i: any) => [i.key, i.suggested]));
async function working(slug: string, teammate: string, title: string) {
  const g = s.gate(`${title}-gate`);
  const tag = s.set(title, [{ waitFile: g.file, summary: "First." }, { summary: "Carried on." }, { summary: "Again." }]);
  const t = await ticket(slug, { title, body: `x ${tag}`, status: "ready", teammate });
  await until(async () => (await view(d, slug, t.id)).running && s.runs(title).length === 1, 20_000, `${title} to run`);
  return { id: t.id as string, gate: g };
}

test("one nobody uses is deleted from every board, also when it was hidden; Undo brings it back as it was", async () => {
  const id = await add("critic", { label: "Critic" });
  await manage("hide", id);
  const before = read(index());
  const h = await handover(id);
  expect(h).toMatchObject({ name: id, handle: "critic", label: "Critic", scope: "global", canDelete: true, why: null, default: null, jobs: [], desks: [] });
  const gone = await del(id, { scope: "global" });
  expect([gone.status, gone.data.error ?? null]).toEqual([200, null]);
  expect(gone.data.deleted).toMatchObject({ name: id, handle: "critic", label: "Critic", scope: "global", moved: { desks: 0, jobs: 0 } });
  for (const slug of ["one", "two"]) {
    const v = await team(slug);
    expect(mate(v, id)).toBeUndefined();
    expect((v.hiddenTeammates ?? []).some((t: any) => t.name === id)).toBe(false);
    expect(old(v, id)).toMatchObject({ handle: "critic", label: "Critic", deleted: true });
    expect((await d.api("POST", `${P(slug)}/tickets`, { title: "New work", teammate: id })).status).toBe(404);
  }
  expect((await del(id)).status).toBe(404);
  const rec = read(record(gone.data.deleted.id));
  expect(schemaProblems("teammate-deleted.schema.json", rec, "teammates-deleted")).toEqual([]);
  expect((await undo(gone.data.deleted.id)).data.restored).toMatchObject({ name: id, handle: "critic" });
  const { revision: _a, ...now } = read(index()), { revision: _b, ...was } = before;
  expect(now).toEqual(was);
  expect(records()).toEqual([]);
}, 60_000);

test("its jobs, schedules and desks go to who is picked, a running one goes on, and Undo gives all of it back", async () => {
  const id = await add("parter", { label: "Parter" });
  const helper = await add("helper");
  await ok("PUT", `${P("two")}/jobs`, { jobs: { small: id } });
  const profile = join(d.home, "profiles/one/profile.json");
  write(profile, { ...read(profile), taskModels: { review: { teammate: id, model: "", effort: "" } } });
  const sc = await schedule("two", id);
  const own = await ticket("one", { title: "Waits in Backlog", teammate: id });
  const done = await ticket("one", { title: "Long done", teammate: id });
  await ok("PATCH", `${P("one")}/tickets/${done.id}`, { status: "done" });
  const w = await working("two", id, "parts");
  const h = await handover(id);
  expect(keys(h)).toEqual([`desk:one/${own.id}`, `desk:two/${w.id}`, `schedule:two/${sc.id}`, "small:two", "tasks:one"].sort());
  const none = await del(id);
  expect([none.status, [...none.data.missing].sort()]).toEqual([409, keys(h)]);
  expect(none.data.error).not.toContain(id);
  const late = await schedule("one", id);
  const r = await del(id, { takers: suggested(h) });
  expect([r.status, r.data.missing]).toEqual([409, [`schedule:one/${late.id}`]]);
  expect(records()).toEqual([]);

  const takers = { ...suggested(r.data.handover), [`desk:one/${own.id}`]: helper, "tasks:one": helper };
  const gone = await del(id, { takers });
  expect([gone.status, gone.data.error ?? null]).toEqual([200, null]);
  expect(gone.data.deleted.moved).toEqual({ desks: 2, jobs: 4 });
  expect((await view(d, "one", own.id)).desk.who).toBe(helper);
  expect((await view(d, "one", done.id)).teammate).toBe(id);
  expect((await view(d, "two", w.id)).desk.who).toBe(defaultId);
  expect(await scheduleOf("two", sc.id)).toBe(defaultId);
  expect(read(profile).taskModels.review.teammate).toBe(helper);
  expect(readFileSync(record(gone.data.deleted.id), "utf8")).toContain("parter");
  const rec = read(record(gone.data.deleted.id));
  expect(schemaProblems("teammate-deleted.schema.json", rec, "teammates-deleted")).toEqual([]);

  const back = await undo(gone.data.deleted.id);
  expect([back.status, back.data.error ?? null]).toEqual([200, null]);
  expect((await view(d, "one", own.id)).desk.who).toBe(id);
  expect(await scheduleOf("two", sc.id)).toBe(id);
  expect(await scheduleOf("one", late.id)).toBe(id);
  expect(read(profile).taskModels.review.teammate).toBe(id);
  expect((await team("two")).jobs.find((j: any) => j.id === "small").who).toBe(id);
  const v = await settled(d, "two", w.id, (x) => x.outcome === "done");
  expect(v.desk.who).toBe(id);
  for (const [slug, x] of [["two", sc], ["one", late]] as const) await ok("DELETE", `${P(slug)}/schedules/${x.id}`).catch(() => {});
}, 120_000);

test("without an Undo the running work goes on with who took over, told who it came from by name", async () => {
  const id = await add("leaver");
  const helper = await add("taker");
  const w = await working("one", id, "leaves");
  const r = await del(id, { takers: { [`desk:one/${w.id}`]: helper } });
  expect(r.status).toBe(200);
  const v = await settled(d, "one", w.id, (x) => x.outcome === "done" && s.runs("leaves").length === 2, 40_000);
  expect(v.desk.who).toBe(helper);
  expect(s.runs("leaves")[1].prompt).toContain("Hand-off from @leaver");
}, 90_000);

test("the default needs a new one first; Undo makes it the default again, unless somebody picked another since", async () => {
  const id = await add("chief");
  const next = await add("second");
  await manage("default", id);
  const h = await handover(id);
  expect(h.default).toMatchObject({ everywhere: true, takers: expect.arrayContaining([defaultId, next]) });
  const no = await del(id, { takers: suggested(h) });
  expect([no.status, no.data.missing]).toEqual([409, ["default"]]);
  const gone = await del(id, { takers: suggested(h), default: next });
  expect([gone.status, gone.data.default]).toEqual([200, next]);
  expect((await team("two")).default).toBe(next);
  expect((await undo(gone.data.deleted.id)).status).toBe(200);
  expect((await team("two")).default).toBe(id);
  const again = await del(id, { takers: suggested(h), default: next });
  await manage("default", defaultId);
  expect((await undo(again.data.deleted.id)).status).toBe(200);
  expect(mate(await team(), id)).toBeDefined();
  expect((await team("two")).default).toBe(defaultId);
}, 60_000);

test("the default of one board only, and a pick somebody changed since, stay right through delete and Undo", async () => {
  const id = await add("local");
  const next = await add("localnext");
  await ok("POST", `${P("two")}/teammates/manage`, { action: "default", scope: "board", name: id, revision: (await team("two")).coreRevision });
  await ok("PUT", `${P("one")}/jobs`, { jobs: { small: id } });
  const h = await handover(id);
  const gone = await del(id, { takers: suggested(h), default: next });
  expect(gone.status).toBe(200);
  expect([(await team()).default, (await team("two")).default]).toEqual([defaultId, next]);
  await ok("PUT", `${P("one")}/jobs`, { jobs: { small: next } });
  expect((await undo(gone.data.deleted.id)).status).toBe(200);
  expect([(await team()).default, (await team("two")).default]).toEqual([defaultId, id]);
  expect((await team()).jobs.find((j: any) => j.id === "small").who).toBe(next);
}, 60_000);

test("its name is free for a new one, old work stays the old one's, and Undo then says why it can't come back", async () => {
  const id = await add("reused", { label: "First one" });
  const done = await ticket("one", { title: "By the first", teammate: id });
  await ok("PATCH", `${P("one")}/tickets/${done.id}`, { status: "done" });
  const gone = await del(id);
  expect(gone.status).toBe(200);
  const other = await add("reused", { label: "New one" });
  expect(other).not.toBe(id);
  expect((await view(d, "one", done.id)).teammate).toBe(id);
  const v = await team();
  expect([old(v, id).label, old(v, id).deleted, mate(v, other).label]).toEqual(["First one", true, "New one"]);
  const no = await undo(gone.data.deleted.id);
  expect([no.status, no.data.error]).toEqual([409, expect.stringContaining("@reused")]);
  expect(mate(await team(), other)).toBeDefined();
}, 60_000);

test("a real change while the window was open is refused with the fresh choices; the same team is not", async () => {
  const id = await add("watched");
  const h = await handover(id);
  const body = { scope: "checked-global", expectedVersion: h.version, expectedSharedVersion: h.sharedVersion, expectedDefault: h.default };
  await manage("rename", id, { newName: "renamed" });
  const no = await del(id, body);
  expect([no.status, no.data.error]).toEqual([409, expect.stringContaining("changed")]);
  expect(no.data.handover).toMatchObject({ name: id, handle: "renamed" });
  await add("bystander");
  const fresh = no.data.handover;
  const yes = await del(id, { ...body, expectedVersion: fresh.version, expectedSharedVersion: fresh.sharedVersion, expectedDefault: fresh.default });
  expect([yes.status, yes.data.error ?? null]).toEqual([200, null]);
}, 60_000);

test("stopped halfway, the deletion is finished at the next start; an Undo stopped halfway too", async () => {
  const id = await add("halfway");
  const t = await ticket("two", { title: "Half", teammate: id });
  await ok("PUT", `${P("two")}/jobs`, { jobs: { small: id } });
  const was = read(index());
  const profile = join(d.home, "profiles/two/profile.json");
  const jobs = read(profile).teammateJobs;
  const r = await del(id, { takers: suggested(await handover(id)) });
  expect(r.status).toBe(200);
  const file = record(r.data.deleted.id);
  d.kill();
  await d.exited();
  // As if the board had stopped after the desks, before the jobs and the team list.
  write(file, { ...read(file), state: "doing" });
  write(index(), { ...was, revision: read(index()).revision + 1 });
  write(profile, { ...read(profile), teammateJobs: jobs });
  await d.respawn();
  await until(() => read(file).state === "done", 45_000, "the rest of the deletion");
  expect(mate(await team(), id)).toBeUndefined();
  expect(read(profile).teammateJobs?.small).not.toBe(id);
  d.kill();
  await d.exited();
  write(file, { ...read(file), state: "undoing" });
  await d.respawn();
  await until(() => !existsSync(file), 45_000, "the Undo");
  expect(mate(await team(), id)).toBeDefined();
  expect(read(profile).teammateJobs.small).toBe(id);
  expect((await view(d, "two", t.id)).desk.who).toBe(id);
}, 120_000);

test("stopped before the last check, a teammate that was given more meanwhile stays, with its desks", async () => {
  const id = await add("busier");
  const t = await ticket("two", { title: "Busy desk", teammate: id });
  const was = read(index());
  const r = await del(id, { takers: suggested(await handover(id)) });
  expect(r.status).toBe(200);
  const file = record(r.data.deleted.id);
  d.kill();
  await d.exited();
  // The desk is handed over, the rest isn't, and somebody had saved a job for it.
  write(file, { ...read(file), state: "doing", applied: false });
  write(index(), { ...was, revision: read(index()).revision + 1 });
  const profile = join(d.home, "profiles/one/profile.json"), before = read(profile);
  write(profile, { ...before, teammateJobs: { ...before.teammateJobs, small: id } });
  await d.respawn();
  await until(() => !existsSync(file), 45_000, "the deletion taken back");
  expect(mate(await team(), id)).toBeDefined();
  expect((await view(d, "two", t.id)).desk.who).toBe(id);
  await ok("PUT", `${P("one")}/jobs`, { jobs: { small: defaultId } });
}, 120_000);

test("Undo works after an older version dropped what the list keeps of deleted ones, and an unfinished Undo isn't done again later", async () => {
  const id = await add("roller", { label: "Roller" });
  const one = (await del(id)).data.deleted;
  const kept = read(record(one.id));
  const { gone: _g, ...older } = read(index());
  write(index(), { ...older, revision: older.revision + 1 });
  expect((await undo(one.id)).status).toBe(200);
  expect(mate(await team(), id)).toMatchObject({ handle: "roller", label: "Roller" });
  write(record(one.id), { ...kept, state: "undoing" });
  const two = (await del(id)).data.deleted;
  expect(existsSync(record(one.id))).toBe(false);
  d.kill();
  await d.exited();
  await d.respawn();
  expect(mate(await team(), id)).toBeUndefined();
  write(record(two.id), { ...read(record(two.id)), state: "undoing" });
  expect((await undo(two.id)).status).toBe(200);
  expect(mate(await team(), id)).toBeDefined();
}, 120_000);

test("a message on a finished ticket of a deleted teammate says who it was and what to do", async () => {
  const id = await add("writer");
  const w = await working("one", id, "written");
  w.gate.release();
  await settled(d, "one", w.id);
  await ok("PATCH", `${P("one")}/tickets/${w.id}`, { status: "done" });
  expect((await del(id, { takers: suggested(await handover(id)) })).status).toBe(200);
  const r = await d.api("POST", `${P("one")}/tickets/${w.id}/chat`, { text: "One more thing" });
  expect([r.status, r.data.error]).toEqual([409, "@writer was deleted. Switch this ticket to another teammate first."]);
}, 60_000);

test("the AI tool lists what needs somebody, deletes and undoes, by handle", async () => {
  const id = await add("toolie");
  const t = await ticket("two", { title: "Left here", teammate: id });
  const mcp = await startMcp(d);
  try {
    const call = (args: object) => mcp.call("manage_teammate", { profile: "one", scope: "global", ...args });
    const revision = (await team()).coreRevision;
    const first = await call({ action: "delete", name: id, revision });
    expect([first.isError, first.text.includes(`desk:two/${t.id}`)]).toEqual([true, true]);
    const done = await call({ action: "delete", name: id, revision, takers: { [`desk:two/${t.id}`]: defaultId } });
    expect([done.isError, done.text]).toEqual([false, expect.stringContaining('"handle":"toolie"')]);
    expect(mate(await team(), id)).toBeUndefined();
    const back = await call({ action: "undo_delete", id: JSON.parse(done.text).deleted.id });
    expect(back.isError, back.text).toBe(false);
    expect((await view(d, "two", t.id)).desk.who).toBe(id);
  } finally {
    await mcp.close();
  }
}, 60_000);

test("the only teammate left can't be deleted, and it says why", async () => {
  const only = await startRoomDaemon();
  try {
    const path = join(only.project, "solo");
    mkdirSync(path, { recursive: true });
    await only.api("POST", "/api/profiles", { name: "Solo", path });
    const why = "@pip is the only teammate. Add another one first.";
    const h = await only.api("GET", `/api/profiles/solo/teammates/${defaultId}/handover`);
    expect([h.data.canDelete, h.data.why]).toEqual([false, why]);
    const r = await only.api("POST", `/api/profiles/solo/teammates/${defaultId}/delete`, { default: defaultId });
    expect([r.status, r.data.error]).toEqual([409, why]);
  } finally {
    await only.stop();
  }
}, 60_000);

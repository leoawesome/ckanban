import { fixtureBot } from "./huddle-bots";
import { startLegacyDaemon as startDaemon } from "./legacy-team";
// Outside-in contract: a teammate's jobs, where it is right now, and deleting it with a hand-over (contracts/api.md
// "One list of teammates"; contracts/data-files.md teammates-deleted/). Two boards that share a teammate, one with its
// own; refused while anything needs somebody; stopped halfway; undone; the older route and the MCP tool.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { Scripts, scriptDir, settled, view } from "./runs";
import { startMcp } from "./mcp";
import { schemaProblems } from "./schema";

const s = new Scripts(scriptDir(mkdtempSync(join(tmpdir(), "ck-contract-mates-"))));
const P = (slug: string) => `/api/profiles/${slug}`;
const read = (f: string) => JSON.parse(readFileSync(f, "utf8"));
const write = (f: string, v: unknown) => writeFileSync(f, `${JSON.stringify(v, null, 2)}\n`);
const CRON = "0 9 * * 1";

/** A board as an older version left it. */
function oldBoard(home: string, project: string, slug: string, more: object = {}) {
  for (const p of [join(home, "profiles", slug, "tickets"), join(project, slug)]) mkdirSync(p, { recursive: true });
  write(join(home, "profiles", slug, "profile.json"), { name: slug, slug, path: join(project, slug), baseBranch: "", createdAt: "2026-11-01T00:00:00.000Z", ...more });
}

let d: Daemon;
// Old squads still refer to names. New squad saves require permanent IDs.
function oldSquad({ scope, ...squad }: { scope: string; name: string; label?: string; roster: object[] }) {
  const file = join(scope === "global" ? d.home : join(d.home, "profiles/one"), "huddle-templates.json");
  const rows = existsSync(file) ? read(file) : [];
  write(file, [...rows.filter((r: any) => r.name !== squad.name), squad]);
}
beforeAll(async () => {
  d = await startDaemon({
    env: { FAKE_SCRIPT_DIR: s.dir, FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "300", CKANBAN_TEST_FAIL_DELETED_MARK: "lastwrite" },
    // One older board, so every AI has its teammate and @claude is the default.
    before: ({ home, project }) => {
      oldBoard(home, project, "old");
      const dir = join(home, "profiles/old/tickets/t_20261201_idle");
      mkdirSync(dir);
      writeFileSync(join(dir, "ticket.md"), "---\nid: t_20261201_idle\ntitle: Draft\nstatus: planning\nteammate: claude\nmode: auto\n---\n");
    },
  });
  await until(() => existsSync(join(d.home, "teammates-moved.json")), 45_000, "the move");
  for (const slug of ["one", "two", "three"]) {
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
const team = (slug: string) => ok("GET", `${P(slug)}/teammates`);
const mate = (v: any, name: string) => v.teammates.find((t: any) => t.name === name);
const add = (slug: string, name: string, more: object = {}) => ok("POST", `${P(slug)}/huddle-presets`, { name, prompt: `You are ${name}.`, provider: "claude", scope: "global", ...more }, 201);
const handover = (slug: string, name: string) => ok("GET", `${P(slug)}/teammates/${name}/handover`);
const del = (slug: string, name: string, body: object = {}) => d.api("POST", `${P(slug)}/teammates/${name}/delete`, body);
const undo = (slug: string, id: string) => d.api("POST", `${P(slug)}/teammates/undo-delete`, { id });
const schedule = (slug: string, more: object) => ok("POST", `${P(slug)}/schedules`, { name: "Weekly look", title: "Look", body: "x", cron: CRON, ...more }, 201);
const ticket = (slug: string, more: object) => ok("POST", `${P(slug)}/tickets`, { title: "A desk", body: "x", mode: "auto", status: "backlog", ...more }, 201);
const keys = (h: any) => [...h.jobs, ...h.desks].map((i: any) => i.key).sort();
/** Everybody takes what is suggested. */
const suggested = (h: any) => Object.fromEntries([...h.jobs, ...h.desks].map((i: any) => [i.key, i.suggested]));
const records = () => (existsSync(join(d.home, "teammates-deleted")) ? readdirSync(join(d.home, "teammates-deleted")) : []);
/** A ticket at work until `gate` is released; its later runs end at once. */
async function working(slug: string, name: string, title: string) {
  const g = s.gate(`${title}-gate`);
  const tag = s.set(title, [{ waitFile: g.file, summary: "First." }, { summary: "Carried on." }, { summary: "Again." }]);
  const t = await ticket(slug, { title, body: `x ${tag}`, status: "ready", teammate: name });
  await until(async () => (await view(d, slug, t.id)).running && s.runs(title).length === 1, 20_000, `${title} to run`);
  return { id: t.id as string, gate: g };
}

describe("jobs", () => {
  test("the list says who does what, and Codex can watch alerts and take small jobs", async () => {
    await add("one", "coder", { provider: "codex" });
    const v = await team("one");
    const who = v.default;
    expect(v.jobs.slice(0, 2)).toEqual([
      { id: "alerts", kind: "alerts", title: "Tells you what needs you", note: expect.any(String), scope: "global", off: null, who },
      { id: "small", kind: "small", title: "Small jobs", note: expect.any(String), scope: "global", off: null, who },
    ]);
    expect(mate(v, who).jobs.map((j: any) => j.id)).toEqual(["alerts", "small"]);
    expect(mate(v, "coder")).toMatchObject({ jobs: [], outsideJobs: { can: true, why: null }, counts: { desks: 0, visiting: 0, meetings: 0, tasks: 0, chats: 0, needsYou: 0 } });
    await add("one", "gem-reader", { provider: "gemini" });
    const no = await d.api("PUT", `${P("one")}/jobs`, { jobs: { small: "gem-reader" } });
    expect(no.status).toBe(409);
    expect(no.data.error).toContain("Gemini");
    await ok("PUT", `${P("one")}/jobs`, { jobs: { small: "coder" } });
    expect((await team("one")).jobs[1].who).toBe("coder");
    expect((await team("two")).jobs[1].who).toBe(who);
    await ok("PUT", `${P("one")}/jobs`, { jobs: { small: who }, scope: "global" });
    await ok("PUT", `${P("one")}/jobs`, { jobs: { alerts: "coder" } });
    expect((await team("two")).jobs[0].who).toBe("coder");
    await ok("PUT", `${P("one")}/jobs`, { jobs: { alerts: who } });
    for (const [jobs, status] of [[{}, 400], [{ washing: "claude" }, 400], [{ small: "nobody" }, 404], [{ "schedule:nope": "claude" }, 404]] as const) {
      expect((await d.api("PUT", `${P("one")}/jobs`, { jobs })).status).toBe(status);
    }
  }, 60_000);

  test("PUT jobs gives them away: this board's small jobs, everybody's alerts, a schedule that only named an AI", async () => {
    await add("one", "helper");
    const sc = await schedule("one", { provider: "claude", model: "sonnet", account: "default" });
    expect(sc.teammate ?? null).toBeNull();
    const before = await team("one");
    expect(before.jobs.find((j: any) => j.id === `schedule:${sc.id}`)).toMatchObject({ who: before.default, title: "Weekly look", named: true, enabled: true, off: null });
    expect((await ok("GET", `${P("one")}/schedules`)).find((x: any) => x.id === sc.id).runsAs).toBe(before.default);
    const v = await ok("PUT", `${P("one")}/jobs`, { jobs: { small: "helper", alerts: "@helper", [`schedule:${sc.id}`]: "helper" } });
    expect(mate(v, "helper").jobs.map((j: any) => [j.id, j.scope])).toEqual([["alerts", "global"], ["small", "board"], [`schedule:${sc.id}`, "board"]]);
    const now = (await ok("GET", `${P("one")}/schedules`)).find((x: any) => x.id === sc.id);
    expect(now).toMatchObject({ teammate: "helper", runsAs: "helper" });
    expect(now.account).toBeUndefined();
    expect([now.provider ?? null, now.model ?? null]).toEqual([null, null]);
    const two = await team("two");
    expect(two.jobs.map((j: any) => [j.id, j.who])).toEqual([["alerts", "helper"], ["small", two.default]]);
    expect(read(join(d.home, "teammates.json")).jobs.alerts).toBe("helper");
  }, 60_000);

  test("a run or a meeting can't change jobs or delete", async () => {
    for (const h of [{ "x-ckanban-run": "t_1" }, { "x-ckanban-huddle-agent": "h/x/t" }] as Record<string, string>[]) {
      expect((await d.api("PUT", `${P("one")}/jobs`, { jobs: { small: "claude" } }, h)).status).toBe(403);
      expect((await d.api("POST", `${P("one")}/teammates/helper/delete`, {}, h)).status).toBe(403);
      expect((await d.api("POST", `${P("one")}/teammates/undo-delete`, { id: "x" }, h)).status).toBe(403);
    }
  }, 30_000);
});

describe("right now", () => {
  test("Planning replies count on the page and Team until snoozed, untouched plans stay out", async () => {
    const now = () => ok("GET", `${P("old")}/teammates/claude/now`);
    expect(await view(d, "old", "t_20261201_idle")).toMatchObject({ status: "planning", attention: null });
    const body = s.set("paper", [{ text: "Both sizes fit. Which do you prefer?" }]);
    const t = await ticket("old", { title: "Paper size", body, status: "planning", teammate: "claude" });
    const { attention } = await settled(d, "old", t.id, row => row.attention?.kind === "reply");
    const page = await now();
    expect(page.places).toMatchObject([{ kind: "desk", ticketId: t.id, state: "need", attention }]);
    expect(page.places[0].planReady).toBeUndefined();
    expect(page.counts).toMatchObject({ desks: 1, needsYou: 1 });
    expect(mate(await team("old"), "claude").counts).toEqual(page.counts);
    await ok("POST", `${P("old")}/tickets/${t.id}/snooze`, { hours: 2 });
    expect(await now()).toMatchObject({ places: [], counts: { desks: 0, needsYou: 0 } });
    expect(mate(await team("old"), "claude").counts.needsYou).toBe(0);
  }, 60_000);

  test("a written plan carries only the ready flag on the page and in hand-over", async () => {
    await add("three", "sketch");
    const input = { title: "Market signs", description: "## Goal\nPaint a sign for each stall." };
    const body = s.set("signs", [{ text: "Ready to paint.", tools: [{ name: "mcp__ckanban__propose_ticket", input, result: "Shown." }] }]);
    const t = await ticket("three", { title: "Signs", body, status: "planning", teammate: "sketch" });
    await settled(d, "three", t.id, row => row.cardWrite?.before && row.attention?.kind === "reply");
    const page = await ok("GET", `${P("three")}/teammates/sketch/now`);
    const leaving = await handover("three", "sketch");
    for (const rows of [page.places, leaving.desks]) {
      expect(rows).toMatchObject([{ ticketId: t.id, state: "need", planReady: true }]);
      expect(JSON.stringify(rows)).not.toContain(input.description.split("\n")[1]);
    }
  }, 60_000);

  test("blocked desk keeps its reason in both views and sorts before finished work", async () => {
    await add("three", "scout");
    const tag = s.set("locked", [{ status: "blocked", summary: "No access." }]);
    const t = await ticket("three", { body: tag, status: "ready", teammate: "scout" });
    const { attention } = await settled(d, "three", t.id, row => row.outcome === "blocked");
    expect(attention.kind).toBe("blocked");
    const w = await working("three", "scout", "checking");
    w.gate.release();
    await settled(d, "three", w.id);
    const v = await ok("GET", `${P("three")}/teammates/scout/now`);
    expect(v.places.map((p: any) => [p.ticketId, p.state])).toEqual([[t.id, "need"], [w.id, "done"]]);
    expect(v.counts).toMatchObject({ desks: 2, needsYou: 1 });
    expect(v.places[0]).toMatchObject({ attention, outcome: "blocked", note: attention.label });
    expect((await handover("three", "scout")).desks.find((p: any) => p.ticketId === t.id)).toMatchObject({ attention, outcome: "blocked", state: "need" });
  }, 60_000);

  test("a desk at work, one that waits and the counts", async () => {
    await add("three", "walker");
    const w = await working("three", "walker", "walks");
    const t = await ticket("three", { title: "Not started", teammate: "walker" });
    let v = await ok("GET", `${P("three")}/teammates/walker/now`);
    expect(v).toMatchObject({ name: "walker", canWork: true, restsTill: null });
    expect(v.places).toEqual([{ kind: "desk", ticketId: w.id, huddleId: null, chatId: null, title: "walks", state: "working", note: expect.anything(), step: null, steps: null, restsTill: null, since: expect.any(String) }]);
    expect(mate(await team("three"), "walker").counts).toEqual({ desks: 1, visiting: 0, meetings: 0, tasks: 0, chats: 0, needsYou: 0 });
    w.gate.release();
    await settled(d, "three", w.id);
    v = await ok("GET", `${P("three")}/teammates/walker/now`);
    expect(v.places.map((p: any) => [p.ticketId, p.state])).toEqual([[w.id, "done"]]);
    expect(v.places.some((p: any) => p.ticketId === t.id)).toBe(false);
    expect((await d.api("GET", `${P("three")}/teammates/nobody/now`)).status).toBe(404);
  }, 60_000);
});

describe("deleting", () => {
  test("says what it leaves, refuses while anything has nobody, then hands all of it over at once", async () => {
    await add("one", "parter", { label: "Parter" });
    await ok("PUT", `${P("two")}/jobs`, { jobs: { small: "parter" } });
    const sc = await schedule("two", { teammate: "parter" });
    const own = await ticket("one", { title: "Waits in Backlog", teammate: "parter" });
    const w = await working("two", "parter", "parts");
    oldSquad({ name: "pair", roster: [{ preset: "parter" }, { preset: "helper", lead: true }], scope: "global" });
    oldSquad({ name: "alone", roster: [{ preset: "parter" }], scope: "board" });
    const h = await handover("one", "parter");
    expect(h).toMatchObject({ name: "parter", label: "Parter", scope: "global", canDelete: true, why: null, default: null, leaves: { meetings: [], visits: [] } });
    expect(keys(h)).toEqual([`desk:one/${own.id}`, `desk:two/${w.id}`, `schedule:two/${sc.id}`, "small:two"]);
    expect(h.desks.find((x: any) => x.ticketId === w.id)).toMatchObject({ board: "two", boardName: "Two", title: "parts", state: "working", running: true, suggested: (await team("two")).default });
    // Codex can take a small job at handover.
    expect(h.jobs.find((j: any) => j.key === "small:two").takers).toContain("coder");
    expect(h.desks[0].takers).toContain("coder");
    expect(h.squads.map((q: any) => [q.name, q.goes])).toEqual([["pair", false], ["alone", true]]);
    expect(h.people.find((p: any) => p.name === "coder").outsideJobs).toBeNull();

    const files = () => ["huddle-presets.json", "teammates.json", "huddle-templates.json"].map((f) => readFileSync(join(d.home, f), "utf8"));
    const before = files();
    const none = await del("one", "parter");
    expect(none.status).toBe(409);
    expect([...none.data.missing].sort()).toEqual(keys(h));
    expect(keys(none.data.handover)).toEqual(keys(h));
    const grok = await del("one", "parter", { takers: { ...suggested(h), "small:two": "gem-reader" } });
    expect(grok.status).toBe(409);
    expect(grok.data.error).toContain("text from outside");
    // Something new between the question and the answer is asked about too.
    const late = await schedule("one", { name: "Late", teammate: "parter" });
    const r = await del("one", "parter", { takers: suggested(h) });
    expect(r.status).toBe(409);
    expect(r.data.missing).toEqual([`schedule:one/${late.id}`]);
    expect(files()).toEqual(before);
    expect((await view(d, "two", w.id)).running).toBe(true);
    expect(records()).toEqual([]);

    const done = await del("one", "parter", { takers: { ...suggested(r.data.handover), [`desk:one/${own.id}`]: "helper" } });
    expect(done.status).toBe(200);
    expect(done.data.deleted).toMatchObject({ name: "parter", label: "Parter", scope: "global", moved: { desks: 2, jobs: 3 } });
    expect(mate(done.data, "parter")).toBeUndefined();
    expect((await view(d, "one", own.id)).desk).toMatchObject({ who: "helper", state: "idle" });
    expect((await view(d, "two", w.id))).toMatchObject({ running: false, desk: { who: (await team("two")).default } });
    const rec = read(join(d.home, "teammates-deleted", records()[0]));
    expect(schemaProblems("teammate-deleted.schema.json", rec, "teammates-deleted")).toEqual([]);
    expect(rec.state).toBe("done");
    expect((await ok("GET", `${P("two")}/schedules`)).find((x: any) => x.id === sc.id).teammate).toBe((await team("two")).default);
    expect(read(join(d.home, "huddle-templates.json")).find((q: any) => q.name === "pair").roster.map((p: any) => p.preset)).toEqual(["helper"]);
    expect((await ok("GET", `${P("one")}/huddle-templates`)).some((q: any) => q.name === "alone")).toBe(false);
    // A new one may take the name.
    await add("two", "parter", { scope: "board" });
    expect((await undo("one", done.data.deleted.id)).status).toBe(200);
  }, 120_000);

  test("Undo puts everything back, and the work that was going on goes on with the same chat", async () => {
    await add("three", "comer");
    const w = await working("three", "comer", "comes");
    const session = (await view(d, "three", w.id)).sessionId;
    const sc = await schedule("three", { provider: "claude", model: "haiku" });
    await ok("PUT", `${P("three")}/jobs`, { jobs: { alerts: "comer", small: "comer" }, scope: "global" });
    await ok("POST", `${P("three")}/teammates/default`, { name: "comer", scope: "global" });
    const was = ["teammates.json", join("profiles", "three", "profile.json")].map((f) => read(join(d.home, f)));
    const list = await team("three");

    const h = await handover("three", "comer");
    expect(h.default).toMatchObject({ everywhere: true, takers: expect.arrayContaining(["claude"]) });
    expect(keys(h)).toEqual(["alerts", `desk:three/${w.id}`, "small"]);
    const no = await del("three", "comer", { takers: suggested(h) });
    expect([no.status, no.data.missing]).toEqual([409, ["default"]]);
    expect((await d.api("DELETE", `${P("three")}/huddle-presets/comer`)).status).toBe(409);
    const gone = await del("three", "comer", { takers: suggested(h), default: "claude" });
    expect(gone.status).toBe(200);
    expect(gone.data.default).toBe("claude");
    expect(gone.data.jobs.filter((j: any) => j.kind !== "schedule").map((j: any) => j.who)).not.toContain("comer");

    const back = await undo("three", gone.data.deleted.id);
    expect(back.status).toBe(200);
    expect(back.data.restored).toMatchObject({ name: "comer", desksKept: [] });
    expect(["teammates.json", join("profiles", "three", "profile.json")].map((f) => read(join(d.home, f)))).toEqual(was);
    expect(back.data.jobs).toEqual(list.jobs);
    expect(records()).toEqual([]);
    const v = await settled(d, "three", w.id, (x) => x.outcome === "done");
    expect([v.sessionId, v.desk.who]).toEqual([session, "comer"]);
    expect((await undo("three", gone.data.deleted.id)).status).toBe(404);
    await ok("DELETE", `${P("three")}/schedules/${sc.id}`).catch(() => {});
    await ok("POST", `${P("three")}/teammates/default`, { name: "claude", scope: "global" });
  }, 120_000);

  test("without an Undo the work goes on with who took over, and then stays with them", async () => {
    await add("three", "leaver");
    const w = await working("three", "leaver", "leaves");
    const h = await handover("three", "leaver");
    const r = await del("three", "leaver", { takers: { ...suggested(h), [`desk:three/${w.id}`]: "walker" } });
    expect(r.status).toBe(200);
    const v = await settled(d, "three", w.id, (x) => x.outcome === "done" && s.runs("leaves").length === 2, 40_000);
    expect(v.desk.who).toBe("walker");
    expect(s.runs("leaves")[1].prompt).toContain("Hand-off from @leaver");
    const back = await undo("three", r.data.deleted.id);
    expect(back.status).toBe(200);
    expect(back.data.restored.desksKept).toEqual([{ board: "three", ticketId: w.id, who: "walker", title: "leaves" }]);
    expect((await view(d, "three", w.id)).desk.who).toBe("walker");
    expect(mate(back.data, "leaver")).toBeDefined();
  }, 120_000);

  test("two of one squad deleted: undoing both, in either order, gives the squad it was; what the user changed stays", async () => {
    for (const n of ["sqa", "sqb", "sqc", "sqd"]) await add("one", n);
    const roster = [{ preset: "sqa", focus: "Names" }, { preset: "sqb" }, { preset: "sqc", lead: true }];
    const squad = async () => read(join(d.home, "huddle-templates.json")).find((q: any) => q.name === "trio")?.roster;
    const names = async () => (await squad())?.map((x: any) => x.preset);
    const gone = async (name: string) => { const r = await del("one", name, { takers: suggested(await handover("one", name)) }); expect(r.status).toBe(200); return r.data.deleted.id as string; };
    const back = async (id: string) => expect((await undo("one", id)).status).toBe(200);
    oldSquad({ name: "trio", roster, scope: "global" });
    for (const [first, second] of [["sqa", "sqb"], ["sqb", "sqa"], ["sqc", "sqb"]]) {
      for (const turned of [false, true]) {
        const ids = [await gone(first), await gone(second)];
        if (turned) ids.reverse();
        await back(ids[0]);
        expect(await names()).toContain(turned ? second : first);
        await back(ids[1]);
        expect([first, second, turned, await squad()]).toEqual([first, second, turned, roster]);
      }
    }
    // Everybody but one, so the squad goes too.
    const all = [await gone("sqa"), await gone("sqb"), await gone("sqc")];
    expect(await names()).toBeUndefined();
    await back(all[1]);
    expect(await names()).toEqual(["sqb"]);
    await back(all[2]);
    await back(all[0]);
    expect(await squad()).toEqual(roster);
    // Changed by the user in between: the new seat and the words stay, the two come back around them.
    const a = await gone("sqa"), b = await gone("sqb");
    oldSquad({ name: "trio", label: "My trio", roster: [{ preset: "sqc" }, { preset: "sqd" }], scope: "global" });
    await back(a);
    await back(b);
    expect(await squad()).toEqual([roster[0], roster[1], { preset: "sqc" }, { preset: "sqd" }]);
    expect(read(join(d.home, "huddle-templates.json")).find((q: any) => q.name === "trio").label).toBe("My trio");
    // A new one under the name, made after the old one had gone: it stays, whoever comes back first.
    for (const turned of [false, true]) {
      oldSquad({ name: "old", roster: [{ preset: "sqa" }, { preset: "sqb" }], scope: "global" });
      const ids = [await gone("sqa"), await gone("sqb")];
      oldSquad({ name: "old", roster: [{ preset: "sqc" }, { preset: "sqd" }], scope: "global" });
      for (const id of turned ? ids.reverse() : ids) await back(id);
      expect(read(join(d.home, "huddle-templates.json")).find((q: any) => q.name === "old").roster).toEqual([{ preset: "sqc" }, { preset: "sqd" }]);
      await ok("DELETE", `${P("one")}/huddle-templates/old?scope=global`);
    }
  }, 120_000);

  test("the default and its jobs handed on twice: undoing both, in either order, gives them back to the first; a pick the user made since stays", async () => {
    for (const n of ["cha", "chb", "chc", "chd"]) await add("one", n);
    const sc = await schedule("one", { teammate: "cha" });
    await ok("POST", `${P("one")}/teammates/default`, { name: "cha", scope: "global" });
    await ok("PUT", `${P("one")}/jobs`, { jobs: { small: "cha", alerts: "cha" }, scope: "global" });
    const state = async () => ({ ...read(join(d.home, "teammates.json")), schedule: (await ok("GET", `${P("one")}/schedules`)).find((x: any) => x.id === sc.id).teammate });
    const was = await state();
    expect([was.default, was.jobs.alerts, was.schedule]).toEqual(["cha", "cha", "cha"]);
    const gone = async (name: string, to: string) => {
      const h = await handover("one", name);
      const r = await del("one", name, { default: to, takers: Object.fromEntries(keys(h).map((k) => [k, to])) });
      expect(r.status).toBe(200);
      return r.data.deleted.id as string;
    };
    const back = async (id: string) => expect((await undo("one", id)).status).toBe(200);
    for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
      const ids = [await gone("cha", "chb"), await gone("chb", "chc"), await gone("chc", "chd")];
      expect((await state()).default).toBe("chd");
      for (const i of order) await back(ids[i]);
      expect([order, await state()]).toEqual([order, was]);
    }
    // The second one back alone: it has what the first one left it.
    const a = await gone("cha", "chb"), b = await gone("chb", "chc");
    await back(b);
    expect(await state()).toMatchObject({ default: "chb", jobs: { alerts: "chb", small: "chb" }, schedule: "chb" });
    const b2 = await gone("chb", "chc");
    // The user picks another default in between: that stays, the jobs still come back.
    await ok("POST", `${P("one")}/teammates/default`, { name: "chd", scope: "global" });
    await back(a);
    await back(b2);
    expect(await state()).toEqual({ ...was, default: "chd" });
    await ok("DELETE", `${P("one")}/schedules/${sc.id}`).catch(() => {});
    await ok("POST", `${P("one")}/teammates/default`, { name: "claude", scope: "global" });
    await ok("PUT", `${P("one")}/jobs`, { jobs: { small: "claude", alerts: "claude" }, scope: "global" });
  }, 120_000);

  test("a squad the user changes while a deletion stops a desk: the deletion is refused and the change stays", async () => {
    for (const n of ["duoa", "duob"]) await add("three", n);
    oldSquad({ name: "duo", roster: [{ preset: "duoa" }, { preset: "duob" }], scope: "global" });
    const w = await working("three", "duoa", "stopped-for-it");
    const takers = suggested(await handover("three", "duoa"));
    const going = del("three", "duoa", { takers });
    await Bun.sleep(30);
    oldSquad({ name: "duo", roster: [{ preset: "duob" }], scope: "global" });
    const r = await going;
    // Saved too late or too early to be in between says nothing here: then the deletion goes through.
    if (r.status === 409) expect(mate(await team("three"), "duoa")).toBeDefined();
    expect(read(join(d.home, "huddle-templates.json")).find((q: any) => q.name === "duo").roster).toEqual([{ preset: "duob" }]);
    w.gate.release();
  }, 60_000);

  test("what it still does: a running meeting, one set for later and its visits", async () => {
    await add("three", "stays");
    await add("three", "sleepy", { provider: "codex" });
    // Use the current writer for the room envelope, then restore the
    // pre-upgrade participant shape before reopening the two meetings.
    const index = join(d.home, "bots-v1/active/index.json");
    const rollback = read(index);
    const backup = join(d.home, "bots-v1/active/backup");
    mkdirSync(backup, { recursive: true });
    write(join(backup, "scope.json"), { rows: [], settings: {}, overrides: {} });
    let now: string, later: string;
    let stopped = false;
    try {
      const botId = fixtureBot(d, "stays", { provider: "claude" });
      write(index, { ...read(index), enabled: true, upgraded: true, revision: read(index).revision + 1 });
      expect((await team("three")).teammates.map((r: any) => r.botId)).toContain(botId);
      const meet = async (title: string, more: object = {}) => (await ok("POST", `${P("three")}/huddles`, { ticketId: (await ticket("three", { title, teammate: botId })).id, roster: [{ botId, handle: "stays" }], ...more }, 201)).id;
      now = await meet("Meets now");
      later = await meet("Meets later", { waitUntil: new Date(Date.now() + 12000).toISOString() });
      d.kill();
      await d.exited();
      stopped = true;
      for (const id of [now, later]) {
        const file = join(d.home, "profiles/three/huddles", id + ".json");
        const room = read(file);
        const seat = room.participants.find((p: any) => p.handle === "stays");
        expect(seat.botId).toBe(botId);
        delete seat.botId;
        seat.preset = "stays";
        write(file, room);
      }
    } finally {
      write(index, { ...rollback, revision: read(index).revision + 1 });
      if (stopped) await d.respawn();
    }
    const visited = await ticket("three", { title: "Visited" });
    const turns = async (id: string) => (await view(d, "three", id)).guestTurns;
    await d.api("POST", `${P("three")}/tickets/${visited.id}/chat`, { text: "@sleepy SLOW one" });
    await d.api("POST", `${P("three")}/tickets/${visited.id}/chat`, { text: "@sleepy two" });
    expect((await turns(visited.id)).map((x: any) => x.status)).toEqual(["working", "queued"]);
    // After restart equally idle meetings can come back in either file order.
    const leaves = (await handover("three", "stays")).leaves;
    expect(leaves.visits).toEqual([]);
    expect(leaves.meetings.map((m: any) => [m.title, m.huddleId]).sort()).toEqual([
      ["Meets later", later], ["Meets now", now],
    ]);
    expect((await handover("three", "sleepy")).leaves.visits).toEqual([expect.objectContaining({ ticketId: visited.id, answers: true, unanswered: 1 })]);
    const gone: Record<string, string> = {};
    for (const n of ["stays", "sleepy"]) {
      const r = await del("three", n, { takers: suggested(await handover("three", n)) });
      expect(r.status).toBe(200);
      gone[n] = r.data.deleted.id;
    }
    // The answer under way still comes; nobody answers the next message in its place.
    const after = await until(async () => { const x = await turns(visited.id); return x[0].status === "done" && x[1].status !== "queued" && x[1].status !== "working" ? x : null; }, 30_000, "the answer under way");
    expect(after[0].hasAnswer).toBe(true);
    expect(after[1]).toMatchObject({ status: "held", gone: true, text: expect.stringContaining("two"), statusLine: "@sleepy was deleted, so nobody answers this. Take it back, or ask someone else." });
    expect(after[1].hasAnswer ?? false).toBe(false);
    expect((await undo("three", gone.sleepy)).status).toBe(200);
    expect((await until(async () => { const x = await turns(visited.id); return x[1].status === "done" ? x : null; }, 30_000, "the answer after the Undo"))[1]).toMatchObject({ hasAnswer: true, ai: "codex" });
    const meeting = async (id: string) => (await ok("GET", `${P("three")}/huddles/${id}`)).huddle;
    const started = await until(async () => { const h = await meeting(later); return h.waitUntil ? null : h; }, 30_000, "the later meeting to start");
    for (const h of [started, await meeting(now)]) {
      expect(h.status).toBe("live");
      expect(h.participants.find((p: any) => p.handle === "stays")).toMatchObject({ gone: true });
    }
    await until(async () => ((await meeting(later)).participants.find((p: any) => p.handle === "stays").costUsd > 0 ? true : null), 20_000, "its turn in the later meeting");
  }, 90_000);

  test("a message waiting for a deleted gallery teammate still gets its answer: the gallery's one can be asked by name", async () => {
    await add("three", "qa", { provider: "codex" });
    const t = await ticket("three", { title: "Asks qa" });
    for (const text of ["@qa SLOW one", "@qa two"]) await d.api("POST", `${P("three")}/tickets/${t.id}/chat`, { text });
    const h = await handover("three", "qa");
    expect(h.leaves.visits).toEqual([expect.objectContaining({ ticketId: t.id, answers: true, unanswered: 0 })]);
    expect((await del("three", "qa", { takers: suggested(h) })).status).toBe(200);
    const turns = await until(async () => { const x = (await view(d, "three", t.id)).guestTurns; return x.every((y: any) => y.status === "done") ? x : null; }, 30_000, "both answers");
    expect(turns.map((x: any) => x.hasAnswer)).toEqual([true, true]);
  }, 60_000);

  test("stopped halfway it is finished at the next start, and one being taken back is taken back", async () => {
    await add("three", "halfway");
    const t = await ticket("three", { title: "Half", teammate: "halfway" });
    await ok("PUT", `${P("three")}/jobs`, { jobs: { small: "halfway" } });
    const presets = read(join(d.home, "huddle-presets.json"));
    const r = await del("three", "halfway", { takers: suggested(await handover("three", "halfway")) });
    expect(r.status).toBe(200);
    const file = join(d.home, "teammates-deleted", `${r.data.deleted.id}.json`);
    d.kill();
    await d.exited();
    // As if the board had stopped after the desks, before the jobs and the row.
    write(file, { ...read(file), state: "doing" });
    write(join(d.home, "huddle-presets.json"), presets);
    const profile = join(d.home, "profiles", "three", "profile.json");
    write(profile, { ...read(profile), teammateJobs: { small: "halfway" } });
    await d.respawn();
    await until(() => read(file).state === "done", 45_000, "the rest of the deletion");
    expect(mate(await team("three"), "halfway")).toBeUndefined();
    expect(read(profile).teammateJobs.small).not.toBe("halfway");
    d.kill();
    await d.exited();
    // One of more than 30 days ago goes for good at the next start.
    const old = join(d.home, "teammates-deleted", "2026-01-02-old.json");
    write(old, { ...read(file), id: "2026-01-02-old", at: "2026-01-02T00:00:00.000Z" });
    write(file, { ...read(file), state: "undoing" });
    await d.respawn();
    await until(() => !existsSync(file), 45_000, "the Undo");
    const v = await team("three");
    expect(mate(v, "halfway").jobs.map((j: any) => j.id)).toEqual(["small"]);
    await until(() => !existsSync(old), 20_000, "the daily clean-up");
    expect((await view(d, "three", t.id)).desk.who).toBe("halfway");
  }, 150_000);

  test("when a file can't be written nothing is deleted: the desk comes back and its work goes on", async () => {
    await add("three", "stuck");
    const w = await working("three", "stuck", "sticks");
    const session = (await view(d, "three", w.id)).sessionId;
    const h = await handover("three", "stuck");
    const kept = records();
    // The teammates' file is in this folder: it can't be replaced.
    chmodSync(d.home, 0o555);
    const r = await del("three", "stuck", { takers: suggested(h) }).finally(() => chmodSync(d.home, 0o755));
    expect(r.status).toBe(500);
    expect(mate(await team("three"), "stuck")).toBeDefined();
    expect(records()).toEqual(kept);
    const v = await settled(d, "three", w.id, (x) => x.outcome === "done");
    expect([v.sessionId, v.desk.who]).toEqual([session, "stuck"]);
  }, 90_000);

  test("when the very last write fails everything is put back, and the work goes on", async () => {
    await add("three", "lastwrite");
    await ok("PUT", P("three") + "/huddle-presets/lastwrite", { scope: "board", label: "Last local" });
    const w = await working("three", "lastwrite", "lasts");
    const session = (await view(d, "three", w.id)).sessionId;
    await ok("PUT", `${P("three")}/jobs`, { jobs: { small: "lastwrite" } });
    const kept = records();
    const h = await ok("GET", P("three") + "/teammates/lastwrite/handover?scope=checked-override");
    const r = await del("three", "lastwrite", { scope: "checked-override", expectedVersion: h.version,
      expectedSharedVersion: h.sharedVersion, expectedDefault: h.default, takers: suggested(h) });
    expect([r.status, r.data.error]).toEqual([500, expect.stringContaining("couldn't write down")]);
    const v = await team("three");
    expect(mate(v, "lastwrite")).toMatchObject({ label: "Last local", shared: true, version: h.version });
    expect(mate(await team("one"), "lastwrite").version).toBe(h.sharedVersion);
    expect(mate(v, "lastwrite").jobs.map((j: any) => j.id)).toEqual(["small"]);
    expect(records()).toEqual(kept);
    const after = await settled(d, "three", w.id, (x) => x.outcome === "done");
    expect([after.sessionId, after.desk.who]).toEqual([session, "lastwrite"]);
    await ok("PUT", `${P("three")}/jobs`, { jobs: { small: "claude" } });
  }, 90_000);

  test("a board's own teammate, its own version of a shared one, and the only one left", async () => {
    await add("one", "twice");
    await ok("PUT", `${P("two")}/huddle-presets/twice`, { model: "opus", scope: "board" });
    const t2 = await ticket("two", { title: "On two", teammate: "twice" });
    // Deleted for all boards from board one: board two keeps its own.
    const r = await del("one", "twice");
    expect(r.status).toBe(200);
    expect(mate(await team("two"), "twice")).toMatchObject({ scope: "board" });
    expect((await view(d, "two", t2.id)).desk.who).toBe("twice");
    expect((await undo("one", r.data.deleted.id)).status).toBe(200);
    // Only this board's version goes: the shared one works here again, nothing to hand over.
    const h = await ok("GET", `${P("two")}/teammates/twice/handover?scope=board`);
    expect([h.reset, h.desks, h.jobs]).toEqual([true, [], []]);
    expect((await d.api("DELETE", `${P("two")}/huddle-presets/twice?scope=board`)).data.reset).toBe(true);
    expect(mate(await team("two"), "twice").scope).toBe("global");
    expect((await del("two", "nobody")).status).toBe(404);
  }, 60_000);

  test("the MCP tool lists what needs somebody, then deletes; a run's can't", async () => {
    await add("two", "toolie", { scope: "board" });
    const t = await ticket("two", { title: "Left here", teammate: "toolie" });
    const run = await startMcp(d, { env: { CKANBAN_TICKET: `two/${t.id}` } });
    const user = await startMcp(d);
    try {
      const no = await run.call("delete_huddle_preset", { profile: "two", name: "toolie" });
      expect([no.isError, no.text.includes("ask the user")]).toEqual([true, true]);
      const first = await user.call("delete_huddle_preset", { profile: "two", name: "toolie" });
      expect(first.isError).toBe(true);
      expect(first.text).toContain(`- desk:two/${t.id}: "Left here" on Two (suggested claude; can be claude, `);
      const done = await user.call("delete_huddle_preset", { profile: "two", name: "toolie", takers: { [`desk:two/${t.id}`]: "gemini" } });
      expect(done).toMatchObject({ isError: false, text: "Deleted @toolie: 1 desk and 0 jobs went to the ones you named. What it learned is kept for 30 days." });
      expect((await view(d, "two", t.id)).desk.who).toBe("gemini");
    } finally {
      await run.close();
      await user.close();
    }
  }, 60_000);

  test("the older route asks the same, and frees one that does nothing at once", async () => {
    await add("two", "plain", { scope: "board" });
    expect((await ok("DELETE", `${P("two")}/huddle-presets/plain`)).reset).toBe(false);
    await add("two", "busy", { scope: "board" });
    const t = await ticket("two", { teammate: "busy" });
    const r = await d.api("DELETE", `${P("two")}/huddle-presets/busy`);
    expect([r.status, r.data.missing]).toEqual([409, [`desk:two/${t.id}`]]);
  }, 60_000);
});

test("a data folder with no default yet: a teammate picked for small jobs does them, and the only one can go", async () => {
  const fresh = await startDaemon({ env: { CKANBAN_TICK_MS: "300" } });
  try {
    await until(() => existsSync(join(fresh.home, "teammates-moved.json")), 45_000, "the move");
    const path = join(fresh.project, "new");
    mkdirSync(path, { recursive: true });
    expect((await fresh.api("POST", "/api/profiles", { name: "New", path })).status).toBe(201);
    expect((await fresh.api("POST", "/api/profiles/new/huddle-presets", { name: "first", prompt: "You are first.", provider: "claude", scope: "global" })).status).toBe(201);
    const v = await fresh.api("PUT", "/api/profiles/new/jobs", { jobs: { small: "first" } });
    expect([v.data.default, v.data.jobs.map((j: any) => [j.id, j.who])]).toEqual([null, [["alerts", null], ["small", "first"]]]);
    // Nobody else could take the small jobs: they go back to the board's older setting.
    const r = await fresh.api("POST", "/api/profiles/new/teammates/first/delete", {});
    expect([r.status, r.data.teammates, r.data.jobs.map((j: any) => j.who)]).toEqual([200, [], [null, null]]);
  } finally {
    await fresh.stop();
  }
}, 90_000);

test("the only teammate can't be deleted", async () => {
  const only = await startDaemon({
    before: ({ home, project }) => {
      oldBoard(home, project, "solo", { defaultTeammate: "lone" });
      write(join(home, "teammates-moved.json"), { version: 1, at: "2026-11-01T00:00:00.000Z", boards: ["solo"], left: [] });
      write(join(home, "teammates.json"), { default: "lone", jobs: { alerts: "lone", small: "lone" } });
      write(join(home, "huddle-presets.json"), [{ name: "lone", prompt: "Alone.", provider: "codex", model: null, effort: null, providerPicked: true, gallery: null, mode: "tagged", workspace: "shared", lead: false, canEdit: false, addedBy: null, addedAt: null }]);
    },
  });
  try {
    const v = await only.api("GET", "/api/profiles/solo/teammates");
    // Codex keeps the alert assignment even when it is the only teammate.
    expect(v.data.jobs).toMatchObject([{ id: "alerts", who: "lone" }, { id: "small", who: "lone" }]);
    const h = (await only.api("GET", "/api/profiles/solo/teammates/lone/handover")).data;
    expect([h.canDelete, h.why]).toEqual([false, "@lone is the only teammate on this board. Add another one first."]);
    for (const r of [await only.api("POST", "/api/profiles/solo/teammates/lone/delete", { default: "lone" }), await only.api("DELETE", "/api/profiles/solo/huddle-presets/lone")]) {
      expect([r.status, r.data.error]).toEqual([409, "@lone is the only teammate on this board. Add another one first."]);
    }
  } finally {
    await only.stop();
  }
}, 90_000);

test("checked teammate writes reject a changed layer before mutation and preserve shared override semantics", async () => {
  const slug = "old", name = "layercheck";
  const url = P(slug) + "/huddle-presets/" + name;
  const review = (scope: string) => d.api("GET", P(slug) + "/teammates/" + name + "/handover?scope=" + scope);
  const change = (scope: string, expectedVersion: unknown, provider = "codex") => d.api("PUT", url, { scope, expectedVersion, provider });
  const current = async () => mate(await team(slug), name);
  await add(slug, name, { scope: "board" });
  const board = await current();
  const stale = async (scope: string, version: unknown) => {
    const before = await current();
    expect((await review(scope)).status).toBe(409);
    expect((await change(scope, version)).status).toBe(409);
    expect((await del(slug, name, { scope, expectedVersion: version, expectedDefault: null })).status).toBe(409);
    expect(await current()).toEqual(before);
  };
  await stale("checked-global", board.version);
  await ok("PUT", url, { scope: "global" });
  await stale("checked-board", board.version);
  const shared = await current();
  expect((await change("checked-global", shared.version)).status).toBe(200);
  await ok("PUT", url, { scope: "board", provider: "claude" });
  const override = await current();
  await stale("checked-global", shared.version);
  await stale("checked-board", override.version);
  expect((await change("checked-override", override.version)).status).toBe(200);
  expect((await current()).scope).toBe("board");
  expect((await current()).shared).toBe(true);
  const h = (await review("checked-override")).data;
  expect(h.scope).toBe("global");
  const body = { scope: "checked-override", expectedVersion: h.version, expectedSharedVersion: h.sharedVersion, expectedDefault: h.default };
  expect((await del(slug, name, { ...body, expectedVersion: override.version })).status).toBe(409);
  expect((await del(slug, name, { ...body, expectedDefault: {} })).status).toBe(409);
  expect((await del(slug, name, body)).status).toBe(200);
  expect(await current()).toBeUndefined();
});

test("old Team tabs must refresh before deleting or changing Runs on", async () => {
  const ui = { "x-ckanban-source": "ui" };
  await add("old", "oldtab", { scope: "board" });
  const before = mate(await team("old"), "oldtab");
  const base = P("old");
  expect((await d.api("PUT", base + "/huddle-presets/oldtab", { scope: "board", provider: "codex", model: null, effort: null, account: null }, ui)).status).toBe(409);
  expect((await d.api("POST", base + "/teammates/oldtab/delete", { takers: {} }, ui)).status).toBe(409);
  expect(mate(await team("old"), "oldtab")).toEqual(before);
});

test("checked deletion requires the reviewed default and replacement, including their current scope", async () => {
  const slug = "old", name = "starts", replacement = "follows";
  await add(slug, name, { scope: "board" });
  await add(slug, replacement, { scope: "board" });
  const set = (name: string) => ok("POST", P(slug) + "/teammates/default", { name, scope: "board" });
  await set(name);
  const review = async () => {
    const h = await ok("GET", P(slug) + "/teammates/starts/handover?scope=checked-board");
    expect(h.default.takers).toContain(replacement);
    return { scope: "checked-board", expectedVersion: h.version, expectedDefault: h.default, default: replacement, takers: suggested(h) };
  };
  const initial = await review();
  await set(replacement);
  expect((await del(slug, name, initial)).status).toBe(409);
  expect((await team(slug)).default).toBe(replacement);
  await set(name);
  await ok("PUT", P(slug) + "/huddle-presets/follows", { scope: "global" });
  expect((await del(slug, name, initial)).status).toBe(409);
  expect((await team(slug)).default).toBe(name);
  const result = await del(slug, name, await review());
  expect(result.status).toBe(200);
  expect(result.data.default).toBe(replacement);
  expect(mate(result.data, name)).toBeUndefined();
});

test("reviewed override also pins the hidden shared row, including without default work", async () => {
  const name = "twolayers";
  await add("old", name);
  await ok("PUT", P("old") + "/huddle-presets/" + name, { scope: "board", label: "Local" });
  const review = () => ok("GET", P("old") + "/teammates/twolayers/handover?scope=checked-override");
  const h = await review();
  expect(h.default).toBeNull();
  await ok("PUT", P("two") + "/huddle-presets/" + name, { scope: "global", label: "Changed" });
  const body = { scope: "checked-override", expectedVersion: h.version, expectedSharedVersion: h.sharedVersion, expectedDefault: null };
  expect((await del("old", name, body)).status).toBe(409);
  expect(mate(await team("old"), name).label).toBe("Local");
  expect(mate(await team("two"), name).label).toBe("Changed");
  const fresh = await review();
  expect(fresh.sharedVersion).toBeTruthy();
  expect((await del("old", name, { ...body, expectedSharedVersion: undefined })).status).toBe(409);
  const gone = await del("old", name, { ...body, expectedSharedVersion: fresh.sharedVersion });
  expect(gone.status).toBe(200);
  expect((await undo("old", gone.data.deleted.id)).status).toBe(200);
  expect(mate(await team("old"), name).label).toBe("Local");
  expect(mate(await team("two"), name).label).toBe("Changed");
});

test("reviewed default catches a replacement override added on a second board", async () => {
  const name = "bothboards", next = "nextboth";
  await add("one", name);
  await add("one", next);
  await ok("POST", P("one") + "/teammates/default", { name, scope: "global" });
  for (const slug of ["one", "two"]) await ok("POST", P(slug) + "/teammates/default", { name, scope: "board" });
  const review = () => ok("GET", P("one") + "/teammates/bothboards/handover?scope=checked-global");
  const h = await review();
  expect(h.default.everywhere).toBe(true);
  expect(h.default.boards.map((b:any) => b.board)).toContain("two");
  await ok("PUT", P("two") + "/huddle-presets/" + next, { scope: "board", label: "Local next" });
  const body = { scope: "checked-global", expectedVersion: h.version, expectedDefault: h.default, default: next, takers: suggested(h) };
  expect((await del("one", name, body)).status).toBe(409);
  for (const slug of ["one","two"]) expect((await team(slug)).default).toBe(name);
  const gone = await del("one", name, { ...body, expectedDefault: (await review()).default });
  expect(gone.status).toBe(200);
  expect((await team("two")).default).toBe(next);
  expect((await undo("one", gone.data.deleted.id)).status).toBe(200);
  for (const slug of ["one","two"]) expect((await team(slug)).default).toBe(name);
});

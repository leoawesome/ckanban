// Outside-in contract: removing an AI from "Your AIs" (contracts/api.md "Removing and adding an AI"; contracts/data-files.md
// ais.json, ais-removed/). Its teammates are deleted or move, its tickets go on with somebody else, Undo puts it all back.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { until } from "./daemon";
import { type Ais, P, read, startAis } from "./ais-support";
import { phone, writeRemoteJson } from "./phone";
import { startMcp } from "./mcp";
import { events, settled } from "./runs";
import { schemaProblems } from "./schema";

let a: Ais;
beforeAll(async () => { a = await startAis({ before: ({ home }) => writeRemoteJson(home, true) }); }, 90_000);
afterAll(async () => { await a?.d.stop(); }, 30_000);

test("one nobody uses goes from all boards at once, and comes back with Undo and with Add", async () => {
  const seen = await events(a.d);
  const v = await a.look("grok");
  expect(v).toMatchObject({ ai: "grok", name: "Grok", canRemove: true, why: null, teammates: [], tickets: [], stays: [], claudeOnly: [], next: { ai: "claude", name: "Claude" } });
  const r = await a.remove("grok");
  expect([r.status, r.data.error ?? null]).toEqual([200, null]);
  expect(r.data.removed).toMatchObject({ ai: "grok", name: "Grok", instead: "claude", deleted: [], moved: [], tickets: 0 });
  expect(await a.isRemoved("grok")).toBe(true);
  await until(() => seen.all.some((e) => e.type === "ais.updated"), 5_000, "the event");
  seen.close();
  expect(schemaProblems("ais.schema.json", read(join(a.d.home, "ais.json")), "ais.json")).toEqual([]);
  expect(schemaProblems("ai-removed.schema.json", read(join(a.d.home, "ais-removed", `${r.data.removed.id}.json`)), "ais-removed")).toEqual([]);
  const twice = await a.remove("grok");
  expect([twice.status, twice.data.error]).toEqual([409, "Grok is already removed."]);
  expect((await a.undo(r.data.removed.id)).data.restored).toMatchObject({ ai: "grok", name: "Grok", desksKept: [], stayDeleted: [] });
  expect(await a.isRemoved("grok")).toBe(false);
  expect(a.records("ais-removed")).toEqual([]);
  expect((await a.undo(r.data.removed.id)).status).toBe(404);

  expect((await a.remove("grok", {}, "two")).status).toBe(200);
  // An AI of the board that is told "it was removed" can't put it back itself.
  expect((await a.addAi("grok", { "x-ckanban-agent": "x" })).status).toBe(403);
  const back = await a.addAi("grok");
  expect([back.status, back.data.added]).toEqual([200, { ai: "grok", name: "Grok", hasTeammate: false }]);
  expect(await a.isRemoved("grok")).toBe(false);
  expect(a.records("ais-removed")).toEqual([]);
  expect((await a.d.api("GET", `${P("one")}/ais/nope/removal`)).status).toBe(404);
}, 60_000);

test("its own teammate is deleted, the others move; running and waiting tickets go on; Undo puts all of it back", async () => {
  const codex = a.own("codex");
  const reviewer = await a.add("reviewer", "codex", { label: "Reviewer" });
  const atWork = await a.onCodex("one", codex, "at-work", true);
  const waits = await a.onCodex("two", reviewer, "waits");
  const moving = await a.onCodex("two", reviewer, "moving", true);
  const fresh = await a.ticket("one", { title: "Not started", teammate: reviewer });
  const sc = await a.ok("POST", `${P("two")}/schedules`, { name: "Weekly look", title: "Look", body: "x", cron: "0 9 * * 1", teammate: codex }, 201);
  const own = await a.ok("POST", `${P("two")}/schedules`, { name: "Its own", title: "Look", body: "x", cron: "0 9 * * 1", teammate: reviewer }, 201);
  const before = { index: a.index(), waits: await a.view("two", waits), atWork: await a.view("one", atWork) };

  const v = await a.look("codex");
  const of = (id: string) => v.teammates.find((t: any) => t.id === id);
  expect(of(codex)).toMatchObject({ handle: "codex", preset: "delete", working: 1, default: null });
  expect(of(codex).desks).toMatchObject([{ key: `desk:one/${atWork}`, running: true, suggested: a.pip, title: "at-work" }]);
  expect(of(codex).jobs).toMatchObject([{ key: `schedule:two/${sc.id}` }]);
  expect(of(reviewer)).toMatchObject({ handle: "reviewer", preset: "move", working: 1 });
  expect(of(reviewer).desks).toHaveLength(3);
  // Nothing changes until every choice is made and still right.
  const stale = await a.d.api("POST", `${P("one")}/ais/codex/remove`, { version: "old", teammates: {}, takers: {} });
  expect([stale.status, stale.data.removal.version]).toEqual([409, v.version]);
  const nobody = await a.remove("codex", { takers: { [`desk:one/${atWork}`]: null } });
  expect([nobody.status, nobody.data.error]).toEqual([409, expect.stringContaining("somebody to take over")]);
  const leaves = await a.remove("codex", { teammates: { [reviewer]: "delete" }, takers: { [`desk:one/${atWork}`]: reviewer } });
  expect([leaves.status, leaves.data.error]).toEqual([409, "@reviewer leaves too, so it can't take over from @codex."]);
  expect(a.index()).toEqual(before.index);
  expect(await a.isRemoved("codex")).toBe(false);

  const r = await a.remove("codex");
  expect([r.status, r.data.error ?? null]).toEqual([200, null]);
  expect(r.data.removed).toMatchObject({ deleted: ["codex"], moved: ["reviewer"], tickets: 2 });
  expect(schemaProblems("ai-removed.schema.json", read(join(a.d.home, "ais-removed", `${r.data.removed.id}.json`)), "ais-removed")).toEqual([]);
  expect(await a.mate(codex)).toBeUndefined();
  expect(await a.mate(reviewer, "two")).toMatchObject({ handle: "reviewer", label: "Reviewer", runsOn: { ai: "claude" } });
  expect((await a.view("two", waits)).desk).toMatchObject({ who: reviewer });
  expect((await a.view("one", atWork))).toMatchObject({ running: false, desk: { who: a.pip } });
  expect((await a.ok("GET", `${P("two")}/schedules`)).map((x: any) => [x.id, x.teammate])).toEqual(expect.arrayContaining([[sc.id, a.pip], [own.id, reviewer]]));
  // One deletion of it can't come back by itself to an AI that isn't there.
  const child = a.records("teammates-deleted")[0].replace(".json", "");
  const alone = await a.d.api("POST", `${P("one")}/teammates/undo-delete`, { id: child });
  expect([alone.status, alone.data.error]).toEqual([409, expect.stringContaining("Codex was removed from your AIs.")]);

  const back = await a.undo(r.data.removed.id);
  expect([back.status, back.data.restored]).toEqual([200, { ai: "codex", name: "Codex", desksKept: [], stayDeleted: [] }]);
  expect(a.index()).toEqual(before.index);
  expect([a.records("ais-removed"), a.records("teammates-deleted")]).toEqual([[], []]);
  expect(await a.view("two", waits)).toMatchObject({ sessionId: before.waits.sessionId, desk: { who: reviewer } });
  expect((await a.ok("GET", `${P("two")}/schedules`)).find((x: any) => x.id === sc.id).teammate).toBe(codex);
  // What was stopped goes on by itself, in the chat it had.
  await until(async () => (await a.view("one", atWork)).running && (await a.view("two", moving)).running, 30_000, "both at work again");
  expect((await a.view("one", atWork)).sessionId).toBe(before.atWork.sessionId);

  // Without an Undo the work goes on with who has it now, told what was done.
  const again = await a.remove("codex");
  expect(again.status).toBe(200);
  const x = await settled(a.d, "two", moving, (t) => t.outcome === "done" && a.s.runs("moving").length === 1, 40_000);
  expect(x).toMatchObject({ desk: { who: reviewer }, conversationProvider: "claude" });
  expect(a.s.runs("moving")[0].prompt).toContain("Hand-off from @reviewer (Codex)");
  await settled(a.d, "one", atWork, (t) => t.outcome === "done" && a.s.runs("at-work").length === 1, 40_000);
  expect(a.s.runs("waits")).toEqual([]);
  // A message wakes the one that waited, on its teammate's new AI.
  expect((await a.d.api("POST", `${P("two")}/tickets/${waits}/chat`, { text: "And now?" })).status).toBe(202);
  await until(() => a.s.runs("waits").length === 1, 30_000, "the answer");

  // Much later: what somebody worked on since stays where it is.
  const late = await a.undo(again.data.removed.id);
  expect(late.status).toBe(200);
  expect(late.data.restored.desksKept.map((k: any) => k.title).sort()).toEqual(["at-work", "moving", "waits"]);
  expect(a.index()).toEqual(before.index);
  expect((await a.view("one", fresh.id)).desk.who).toBe(reviewer);
}, 180_000);

test("while it is removed the server refuses it on every way in", async () => {
  const reviewer = (await a.team()).teammates.find((t: any) => t.handle === "reviewer").name;
  const note = "Gemini was removed from your AIs. Add it back in Team, Defaults, before you use it.";
  await a.ok("PATCH", P("one"), { provider: "gemini", huddleProvider: "gemini" });
  expect((await a.remove("gemini")).status).toBe(200);
  const no = async (m: string, path: string, body: unknown) => {
    const r = await a.d.api(m, path, body);
    expect([m, path, r.status >= 400, r.data?.error ?? r.text]).toEqual([m, path, true, expect.stringContaining(note)]);
  };
  await no("POST", `${P("one")}/teammates/create`, { name: "helper", provider: "gemini", scope: "global" });
  // The teammate's own page, where its AI is changed.
  const home = `${P("one")}/bot-homes`;
  const { revision } = (await phone(a.d, "POST", home, {})).data;
  const page = await phone(a.d, "POST", `${home}/${reviewer}/preview`, { revision, profile: { name: "reviewer", label: "Reviewer", does: "", agent: { provider: "gemini", model: null, effort: null } } });
  expect([page.status >= 400, page.data.error]).toEqual([true, expect.stringContaining(note)]);
  await no("POST", `${P("one")}/tickets`, { title: "x", provider: "gemini" });
  await no("PATCH", P("two"), { huddleProvider: "gemini" });
  await no("PATCH", P("two"), { provider: "gemini" });
  await no("PATCH", P("two"), { helperProvider: "gemini" });
  await no("POST", "/api/profiles", { name: "Three", path: a.d.project, provider: "gemini" });
  // A setting from before that still names it is sent back with the form, and everything keeps working.
  await a.ok("PATCH", P("one"), { provider: "gemini", huddleProvider: "gemini", name: "One more" });
  const t = await a.ticket("one", { title: "Runs", body: `x ${a.s.set("runs", [{ summary: "Done." }])}`, status: "ready" });
  expect(await settled(a.d, "one", t.id, (v) => v.outcome === "done")).toMatchObject({ conversationProvider: "claude" });
  await no("POST", `${P("one")}/tickets/${t.id}/handoff`, { provider: "gemini" });
  const cli = await a.d.cli(["add", "From the command line", "--provider", "gemini"]);
  expect(cli.code).not.toBe(0);
  // The tools the AIs use.
  const m = await startMcp(a.d, { cwd: join(a.d.project, "one") });
  for (const [tool, args] of [["create_ticket", { title: "From a tool", provider: "gemini" }], ["update_ticket", { id: t.id, provider: "gemini" }]] as const) {
    const r = await m.call(tool, args);
    expect([tool, r.isError, r.text]).toEqual([tool, true, expect.stringContaining("removed")]);
  }
  await m.close();
  await a.ok("PATCH", P("one"), { provider: null, huddleProvider: null });
  expect((await a.addAi("gemini")).status).toBe(200);
}, 90_000);

test("the default teammate moves or hands over, and somebody always stays", async () => {
  const before = a.index();
  // Claude takes @pip along: Codex does its work from now on.
  const v = await a.look("claude");
  expect(v.claudeOnly.length).toBeGreaterThan(0);
  expect(v.next).toEqual({ ai: "codex", name: "Codex" });
  const pip = v.teammates.find((t: any) => t.id === a.pip);
  expect(pip).toMatchObject({ preset: "move", default: { everywhere: true } });
  const noDefault = await a.remove("claude", { teammates: { [a.pip]: "delete" } });
  expect([noDefault.status, noDefault.data.error]).toEqual([409, expect.stringContaining("pick another default first")]);
  const all = Object.fromEntries((await a.team()).teammates.map((t: any) => [t.name, "delete"]));
  expect((await a.team()).teammates.some((t: any) => t.runsOn.ai !== "claude")).toBe(true);
  const r = await a.remove("claude");
  expect([r.status, r.data.error ?? null]).toEqual([200, null]);
  expect(Object.keys(all).length).toBeGreaterThan(1);
  expect((await a.mate(a.pip)).runsOn.ai).toBe("codex");
  const t = await a.ticket("one", { title: "On Codex", body: "RESULT-DONE", status: "ready" });
  expect(await settled(a.d, "one", t.id, (x) => x.outcome === "done")).toMatchObject({ conversationProvider: "codex" });
  expect((await a.undo(r.data.removed.id)).status).toBe(200);
  expect(a.index()).toEqual(before);
  expect(existsSync(join(a.d.home, "ais.json"))).toBe(true);
}, 90_000);

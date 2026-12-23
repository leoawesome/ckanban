import { startLegacyDaemon as startDaemon } from "./legacy-team";
// Outside-in contract: who does tasks (contracts/api.md "Who does tasks"). When a task is made it gets whoever is at the
// main ticket's desk ("Follow the ticket"), or the teammate the plan or the board's setting names, reviews included. It
// runs on that teammate's own model and effort, moved one step when the row says so; an old row's model or effort counts
// for nothing. A model or effort the main ticket names is that one task's, or refused when its teammate can't use it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, until } from "./daemon";
import { startMcp } from "./mcp";
import { parseTicketFile } from "./files";
import { Scripts, scriptDir, settled, view } from "./runs";
import { schemaProblems } from "./schema";

const AT = "2026-11-01T00:00:00.000Z";
const KINDS = ["explore", "design", "build", "fix", "test", "review", "with_you", "group", "round"];
const REVIEW_OPUS = { review: { model: "opus", effort: "high" } };
const write = (file: string, v: unknown) => writeFileSync(file, typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);

function board(home: string, project: string, slug: string, more: Record<string, unknown> = {}) {
  const dir = join(home, "profiles", slug);
  const path = join(project, slug);
  for (const p of [join(dir, "tickets"), path]) mkdirSync(p, { recursive: true });
  write(join(dir, "profile.json"), { name: slug, slug, path, baseBranch: "", createdAt: AT, ...more });
}
const mate = (name: string, more: object) => ({
  name, prompt: `You are ${name}.`, provider: "claude", model: null, effort: null, providerPicked: true, gallery: null, mode: "tagged", workspace: "shared",
  lead: false, canEdit: false, addedBy: null, addedAt: null, ...more,
});

/** A daemon with its helpers; the boards are older ones, so each AI gets its own teammate at start. */
async function start(root: string, boards: (home: string, project: string, claudeDir: string) => void, env: Record<string, string> = {}) {
  const s = new Scripts(scriptDir(root));
  const d = await startDaemon({ env: { FAKE_SCRIPT_DIR: s.dir, CKANBAN_TICK_MS: "300", ...env }, before: ({ home, project, claudeDir }) => boards(home, project, claudeDir) });
  await until(async () => (await d.api("GET", "/api/profiles/plain/teammates")).data.default, 45_000, "the AIs' own teammates");
  let n = 0;
  const P = (slug: string) => `/api/profiles/${slug}`;
  const meta = (slug: string, id: string) => parseTicketFile(readFileSync(join(d.home, "profiles", slug, "tickets", id, "ticket.md"), "utf8")).meta as any;
  /** A main ticket whose run waits, so calls in its name are its own; `free` lets it end. */
  const main = async (slug: string, more: object = {}) => {
    const name = `main-${++n}`;
    const gate = s.gate(name);
    const t = (await d.api("POST", `${P(slug)}/tickets`, { title: `Feature ${n}`, body: `x ${s.set(name, [{ waitFile: gate.file }])}`, mode: "auto", ...more })).data;
    expect((await d.api("PATCH", `${P(slug)}/tickets/${t.id}`, { status: "ready" })).status).toBe(200);
    await until(async () => (await view(d, slug, t.id)).status === "in_progress", 20_000, "main to start");
    const headers = { "x-ckanban-run": `${slug}/${t.id}` };
    const task = (title: string, body: object = {}) => d.api("POST", `${P(slug)}/tickets`, { title, body: "x", ...body }, headers);
    return { id: t.id as string, task, free: gate.release };
  };
  /** "who ai model effort" per kind, each made as a task that waits for nothing. */
  const table = async (slug: string) => {
    const m = await main(slug);
    const rows: Record<string, string> = {};
    let assigned: string | undefined;
    for (const kind of KINDS) {
      const r = await m.task(`A ${kind}`, { kind });
      expect(r.status).toBe(201);
      const t = r.data;
      if (kind === "test" && ["painter", "brush"].includes(t.teammate)) assigned = t.id;
      rows[kind] = [t.teammate ?? "-", t.provider, t.model ?? "-", t.effort ?? "-"].join(" ");
    }
    m.free();
    // Handover checks the whole ticket. Wait for the final write after running turns false.
    if (assigned) await settled(d, slug, assigned, t => t.status === "done" && t.runStartedAt == null);
    return rows;
  };
  return { d, s, P, meta, main, table };
}

describe("a board with every AI", () => {
  let w: Awaited<ReturnType<typeof start>>;
  let root: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ck-contract-who-"));
    w = await start(root, (home, project, claudeDir) => {
      // Older models follow this; Opus 5.5 and newer don't.
      write(join(claudeDir, "settings.json"), { model: "opus", effortLevel: "xhigh" });
      board(home, project, "plain");
      board(home, project, "older", { model: "claude-opus-4-8", taskModels: { review: { effortStep: 1 }, group: { effortStep: -1 } } });
      board(home, project, "leo", { taskModels: REVIEW_OPUS, model: "opus", effort: "high" });
      board(home, project, "rows", { codexModel: "gpt-6-luna", codexEffort: "low", taskModels: { test: { provider: "codex", model: "", effort: "" }, build: { model: "sonnet", effort: "low" }, fix: { provider: "claude", model: "opus", effort: "high" } } });
      board(home, project, "alone");
      board(home, project, "picks", { codexModel: "gpt-fake-1", codexEffort: "high", taskModels: { review: { effortStep: 1 }, fix: { effortStep: -1 } } });
      write(join(home, "profiles", "picks", "huddle-presets.json"), [mate("painter", { model: "fable", effort: "high" })]);
      write(join(home, "profiles", "leo", "huddle-presets.json"), [mate("critic", { provider: "codex" })]);
      write(join(home, "profiles", "alone", "huddle-presets.json"), [mate("painter", { model: "fable", effort: "xhigh" }), mate("reviewer", {})]);
    });
  }, 90_000);
  afterAll(async () => {
    await w?.d.stop();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);

  test("no settings: every kind, reviews too, goes to whoever is at the desk on its own model", async () => {
    expect(await w.table("plain")).toEqual(Object.fromEntries(KINDS.map((k) => [k, "claude claude - -"])));
  }, 60_000);

  test("an old row with a model loads and counts as the teammate's; a step moves the effort one level", async () => {
    const { d, P } = w;
    expect((await d.api("GET", P("leo"))).data.taskModels).toEqual(REVIEW_OPUS);
    expect(await w.table("leo")).toEqual(Object.fromEntries(KINDS.map((k) => [k, "claude claude opus high"])));
    // A reviewer on the board gets nothing special: a review follows the ticket like every other kind.
    expect((await d.api("POST", `${P("leo")}/huddle-presets`, { name: "reviewer", prompt: "Review it.", provider: "claude", model: "fable", scope: "board" })).status).toBeLessThan(300);
    expect((await w.table("leo")).review).toBe("claude claude opus high");
    const saved = await d.api("PATCH", P("leo"), { taskModels: { review: { effortStep: 1 } } });
    expect(saved.data.taskModels).toEqual({ review: { model: "", effort: "", effortStep: 1 } });
    try {
      expect(await w.table("leo")).toMatchObject({ review: "claude claude opus xhigh", build: "claude claude opus high" });
      // No effort anywhere: the step starts from what Claude Code uses for the model, not from a setting it ignores.
      expect((await d.api("PATCH", P("plain"), { taskModels: { review: { effortStep: 1 }, group: { effortStep: -1 } } })).status).toBe(200);
      expect(await w.table("plain")).toMatchObject({ review: "claude claude - high", group: "claude claude - low", build: "claude claude - -" });
      expect(await w.table("older")).toMatchObject({ review: "claude claude claude-opus-4-8 max", group: "claude claude claude-opus-4-8 high", build: "claude claude claude-opus-4-8 -" });
      expect((await d.api("PATCH", P("plain"), { taskModels: { review: { effortStep: 2 } } })).data.error).toContain("effortStep must be");
    } finally {
      await d.api("PATCH", P("leo"), { taskModels: null });
      await d.api("PATCH", P("plain"), { taskModels: null });
    }
  }, 120_000);

  test("older rows: an AI alone means its own teammate, a model or effort counts for nothing", async () => {
    expect(await w.table("rows")).toMatchObject({ test: "codex codex gpt-6-luna low", build: "claude claude - -", fix: "claude claude - -", explore: "claude claude - -" });
  }, 60_000);

  test("a copy of whoever is at the desk: name, instructions, AI, model and effort; a later change there leaves it", async () => {
    const { d, P, meta } = w;
    const m = await w.main("alone", { teammate: "painter" });
    const build = (await m.task("Build it", { kind: "build", planKey: "b" })).data;
    expect(build).toMatchObject({ teammate: "painter", teammatePrompt: "You are painter.", provider: "claude", model: "fable", effort: "xhigh", desk: { who: "painter" } });
    expect((await m.task("Look", { kind: "explore" })).data).toMatchObject({ teammate: "painter", model: "fable", effort: "xhigh" });
    // The teammate that built the work may review it.
    const review = (await m.task("Review it", { kind: "review", dependsOn: ["b"] })).data;
    expect(review).toMatchObject({ teammate: "painter", model: "fable", effort: "xhigh" });
    expect(review.sameReviewer ?? null).toBeNull();
    m.free();
    // A task's result may wake the main ticket again in between: refused while it runs.
    await until(async () => (await d.api("POST", `${P("alone")}/tickets/${m.id}/desk/carry`, { who: "codex" })).status === 202, 40_000, "the hand-over");
    expect(meta("alone", build.id)).toMatchObject({ teammate: "painter", provider: "claude", model: "fable" });
    expect(schemaProblems("ticket.schema.json", { ...meta("alone", build.id), body: "x" }, build.id)).toEqual([]);
  }, 60_000);

  test("the plan names one: its AI comes along; a wrong name or another AI is refused and makes nothing", async () => {
    const { d, P } = w;
    const m = await w.main("alone");
    expect((await m.task("Painter builds", { kind: "build", teammate: "@painter" })).data).toMatchObject({ teammate: "painter", model: "fable", effort: "xhigh" });
    expect((await m.task("Codex looks", { kind: "explore", teammate: "codex" })).data).toMatchObject({ teammate: "codex", provider: "codex" });
    expect((await m.task("On Codex", { kind: "build", provider: "codex" })).data).toMatchObject({ teammate: "codex", provider: "codex" });
    const nobody = await m.task("Nobody", { teammate: "ghost" });
    expect([nobody.status, nobody.data.error]).toEqual([404, "There is no teammate @ghost on this board."]);
    const mixed = await m.task("Mixed", { teammate: "painter", provider: "codex" });
    expect(mixed.status).toBe(400);
    expect(mixed.data.error).toContain("@painter runs on Claude");
    const family = (await d.api("GET", `${P("alone")}/tickets/${m.id}/family`)).text;
    expect(["Codex looks", '"Nobody"', '"Mixed"'].map((x) => family.includes(x))).toEqual([true, false, false]);
    m.free();
  }, 60_000);

  test("an effort named for one task is kept and used by its run; the next task follows the teammate again", async () => {
    const { d, s, meta } = w;
    const m = await w.main("picks", { teammate: "painter" });
    try {
      const t = await m.task("Think hard", { kind: "explore", effort: "xhigh", body: s.set("hard", [{}]) });
      expect(t.data).toMatchObject({ teammate: "painter", model: "fable", effort: "xhigh" });
      expect(meta("picks", t.data.id)).toMatchObject({ model: "fable", effort: "xhigh" });
      await settled(d, "picks", t.data.id, (x) => x.status === "done");
      const [run] = s.runs("hard");
      expect(run.args[run.args.indexOf("--effort") + 1]).toBe("xhigh");
      expect((await m.task("As usual", { kind: "explore" })).data).toMatchObject({ teammate: "painter", model: "fable", effort: "high" });
    } finally { m.free(); }
  }, 60_000);

  test("a model and an effort named for one task: each kept exactly, the rest follows the teammate, the step leaves a named effort", async () => {
    const { d } = w;
    const m = await w.main("picks", { teammate: "painter" });
    const on = async (kind: string, more: object, teammate = "painter") => {
      const { data: t } = await m.task(`Pick ${kind} ${teammate} ${JSON.stringify(more)}`, { kind, teammate, ...more });
      return [t.model ?? "-", t.effort ?? "-", (t.runsOn?.picked ?? []).join("+")].join(" ");
    };
    try {
      expect(await on("explore", { model: "claude-opus-5-6", effort: "xhigh" })).toBe("claude-opus-5-6 xhigh model+effort");
      expect(await on("explore", { model: "claude-opus-5-6" })).toBe("claude-opus-5-6 high model");
      expect(await on("explore", { effort: "low" })).toBe("fable low effort");
      expect(await on("explore", {})).toBe("fable high ");
      expect(await on("explore", { model: "", effort: null })).toBe("fable high ");
      // Review steps the effort up, fix down: only when no effort is named.
      expect(await on("review", {})).toBe("fable xhigh ");
      expect(await on("review", { effort: "medium" })).toBe("fable medium effort");
      expect(await on("fix", { model: "claude-opus-5-6" })).toBe("claude-opus-5-6 medium model");
      // The model doesn't offer the teammate's effort: the closest one, or none for a model without levels.
      expect(await on("review", { model: "claude-opus-4-6" })).toBe("claude-opus-4-6 high model");
      expect(await on("explore", { model: "claude-haiku-4-5" })).toBe("claude-haiku-4-5 - model");
      // A Codex teammate: its own models and levels.
      expect(await on("explore", {}, "codex")).toBe("gpt-fake-1 high ");
      expect(await on("explore", { effort: "low" }, "codex")).toBe("gpt-fake-1 low effort");
      expect(await on("explore", { model: "gpt-fake-mini" }, "codex")).toBe("gpt-fake-mini low model");
      expect(await on("explore", { model: "gpt-fake-mini", effort: "low" }, "codex")).toBe("gpt-fake-mini low model+effort");
      // Neither the teammate nor the board changed.
      const mates = (await d.api("GET", `${w.P("picks")}/huddle-presets`)).data;
      expect(mates.find((x: any) => x.name === "painter")).toMatchObject({ model: "fable", effort: "high" });
      expect((await d.api("GET", w.P("picks"))).data).toMatchObject({ codexModel: "gpt-fake-1", codexEffort: "high" });
    } finally { m.free(); }
  }, 60_000);

  test("a model of another AI or an effort that isn't offered is refused and makes no task", async () => {
    const { d, P } = w;
    const m = await w.main("picks", { teammate: "painter" });
    const no = async (more: object) => {
      const r = await m.task("Refused one", { kind: "build", ...more });
      expect(r.status).toBe(400);
      return r.data.error as string;
    };
    try {
      expect(await no({ model: "gpt-fake-1" })).toBe('The model "gpt-fake-1" can\'t be used by @painter, which runs on Claude. It is a Codex model: name a teammate that runs on Codex, or leave model out. No task was made.');
      expect(await no({ teammate: "codex", model: "opus" })).toContain('"opus" can\'t be used by @codex, which runs on Codex. It is a Claude model: name a teammate that runs on Claude');
      expect(await no({ teammate: "codex", model: "gpt-9" })).toContain("Use one of gpt-fake-1, gpt-fake-mini");
      expect(await no({ effort: "ultra" })).toContain('"ultra" can\'t be used by @painter, which runs on Claude. Fable 5.2 offers low, medium, high, xhigh, max.');
      expect(await no({ teammate: "codex", effort: "xhigh" })).toContain('"xhigh" can\'t be used by @codex, which runs on Codex. GPT Fake 1 offers low, medium, high.');
      expect(await no({ teammate: "codex", model: "gpt-fake-mini", effort: "high" })).toContain("offers low.");
      expect(await no({ model: "claude-haiku-4-5", effort: "low" })).toContain("has no effort levels");
      expect((await d.api("GET", `${P("picks")}/tickets/${m.id}/family`)).text).not.toContain("Refused one");
    } finally { m.free(); }
  }, 60_000);

  test("the same brief on another model or effort is a new task; a repeated call finds its own", async () => {
    const m = await w.main("picks", { teammate: "painter" });
    try {
      const make = async (more: object) => (await m.task("Same brief", { kind: "explore", ...more })).data;
      const first = await make({});
      const hard = await make({ effort: "xhigh" });
      expect([hard.id === first.id, hard.effort]).toEqual([false, "xhigh"]);
      expect(await make({ effort: "xhigh" })).toMatchObject({ id: hard.id, reused: true, runsOn: { effort: "xhigh", picked: ["effort"] } });
      const keyed = (await m.task("Keyed", { planKey: "k" })).data;
      const other = await m.task("Keyed", { planKey: "k", effort: "max" });
      expect([other.status, other.data.error]).toEqual([400, `The key "k" already belongs to ${keyed.id}, which runs on another model or effort. Use another key for a new task.`]);
    } finally { m.free(); }
  }, 60_000);

  test("create_ticket and get_ticket say which model and effort, picked or default", async () => {
    const { d, P } = w;
    const m = await w.main("picks", { teammate: "painter" });
    const mcp = await startMcp(d, { env: { CKANBAN_TICKET: `picks/${m.id}` } });
    const user = await startMcp(d);
    let n = 0;
    const make = async (args: object) => {
      const r = await mcp.call("create_ticket", { profile: "picks", title: `Mcp ${++n}`, body: "x", kind: "explore", ...args });
      const id = r.text.match(/t_\d{8}_\w+/)?.[0] ?? "";
      const shown = r.isError ? "" : (await user.call("get_ticket", { profile: "picks", id })).text;
      return { ...r, lines: shown.split("\n").filter((l) => /^(model|effort): /.test(l)) };
    };
    try {
      const both = await make({ model: "claude-opus-5-6", effort: "xhigh" });
      expect(both.text).toContain("(explore): Mcp 1. Runs on @painter, Opus 5.6 at xhigh (picked for this task). The board starts it");
      expect(both.lines).toEqual(["model: Opus 5.6", "effort: xhigh"]);
      expect((await make({ model: "claude-opus-5-6" })).text).toContain("Runs on @painter, Opus 5.6 at high (model picked for this task).");
      expect((await make({ effort: "low" })).text).toContain("Runs on @painter, Fable 5.2 at low (effort picked for this task).");
      expect((await make({})).text).toContain("Runs on @painter, Fable 5.2 at high. The board");
      const codex = await make({ teammate: "codex", effort: "medium" });
      expect(codex.text).toContain("Runs on @codex, GPT Fake 1 at medium (effort picked for this task).");
      // Nothing set anywhere: what Claude Code uses, marked as the default.
      const plain = await make({ teammate: "claude" });
      expect(plain.text).toContain("Runs on @claude, Opus 5.5 (default) at medium (default).");
      expect(plain.lines).toEqual(["model: Opus 5.5 (default)", "effort: medium (default)"]);
      expect(await make({ model: "gpt-fake-1" })).toMatchObject({ isError: true, text: expect.stringContaining("can't be used by @painter") });
      // While the feature's tasks are paused too.
      expect((await d.api("POST", `${P("picks")}/tickets/${m.id}/plan`, { action: "pause" })).status).toBe(200);
      const paused = await make({ effort: "max" });
      expect(paused.text).toContain("Runs on @painter, Fable 5.2 at max (effort picked for this task). It won't start yet");
    } finally {
      await mcp.close();
      await user.close();
      m.free();
    }
  }, 90_000);

  test("Team defaults stay separate from board exceptions and new tasks read both", async () => {
    const { d, P, meta, s } = w;
    const get = async (slug: string) => (await d.api("GET", P(slug) + "?teamDefaults=1")).data;
    const row = { teammate: "claude", effortStep: -1 };
    const shared = (teamDefaults: object) => d.api("PATCH", P("alone"), { teamDefaults });
    const local = { teammate: "painter", effortStep: 1 };
    expect((await shared({ taskModels: { design: local } })).status).toBe(400);
    const before = (await get("leo")).board;
    try {
      expect((await shared({ model: "sonnet", codexEffort: "high", taskModels: { design: row } })).status).toBe(200);
      expect((await get("leo")).board).toEqual(before);
      expect((await get("plain")).shared).toMatchObject({ model: "sonnet", codexEffort: "high", taskModels: { design: row } });
      const save = (taskModels: object | null) => d.api("PATCH", P("alone"), { taskModels });
      expect((await save({ design: local })).status).toBe(200);
      expect((await get("alone")).board.taskModels.design).toMatchObject(local);
      const m = await w.main("alone");
      try {
        const first = await m.task("Local", { kind: "design" });
        expect(first.data).toMatchObject({ teammate: "painter", model: "fable", effort: "max" });
        expect((await save(null)).status).toBe(200);
        const inherited = await m.task("Shared", { kind: "design", body: s.set("inherit", [{}]) });
        expect(inherited.data).toMatchObject({ teammate: "claude", effort: "low" });
        expect(meta("alone", first.data.id)).toMatchObject({ teammate: "painter", model: "fable", effort: "max" });
        await settled(d, "alone", inherited.data.id, t => t.status === "done");
        const [run] = s.runs("inherit");
        expect(run.args[run.args.indexOf("--effort") + 1]).toBe("low");
        expect((await m.task("Just build", { kind: "build" })).data).toMatchObject({ kind: "build", teammate: "claude" });
      } finally { m.free(); }
    } finally {
      await shared({ taskModels: null, model: null, codexEffort: null });
      await d.api("PATCH", P("alone"), { taskModels: null });
    }
  }, 60_000);

  test("a saved Design assignment reaches the running teammate", async () => {
    const { d, P, s, meta } = w;
    const row = { teammate: "painter", effortStep: -1 };
    const saved = await d.api("PATCH", P("alone"), { taskModels: { design: row } });
    expect(saved.data.taskModels.design).toEqual({ ...row, model: "", effort: "", provider: "claude" });
    const m = await w.main("alone");
    try {
      const task = await m.task("Draw the layout", { kind: "design", body: s.set("sketch", [{}]) });
      expect(task.status).toBe(201);
      expect(meta("alone", task.data.id)).toMatchObject({ teammate: "painter", model: "fable", effort: "high", kind: "design", tool: true, teammatePrompt: "You are painter." });
      await settled(d, "alone", task.data.id, t => t.status === "done");
      const [run] = s.runs("sketch");
      expect(run.args[run.args.indexOf("--model") + 1]).toBe("fable");
      expect(run.args[run.args.indexOf("--effort") + 1]).toBe("high");
      expect(run.args.join(" ") + run.prompt).toContain("You are painter.");
    } finally {
      m.free();
      await d.api("PATCH", P("alone"), { taskModels: null });
    }
  }, 60_000);

  test("the setting names one, follows a rename, and is kept when its teammate is gone", async () => {
    const { d, P } = w;
    const set = (taskModels: object) => d.api("PATCH", P("alone"), { taskModels });
    const r = await set({ test: { teammate: "@painter", model: "", effort: "low" }, build: { model: "opus", effort: "medium" }, explore: { model: "", effort: "" } });
    // An older page's model and effort are taken and dropped.
    expect(r.data.taskModels).toEqual({ test: { provider: "claude", model: "", effort: "", teammate: "painter" } });
    expect((await set({ test: { teammate: "ghost", model: "", effort: "" } })).data.error).toContain("there is no teammate @ghost");
    expect((await w.table("alone")).test).toBe("painter claude fable xhigh");
    expect((await d.api("POST", `${P("alone")}/huddle-presets/painter/rename`, { name: "brush", scope: "board" })).status).toBe(200);
    const rows = (await d.api("GET", P("alone"))).data.taskModels;
    expect(rows.test.teammate).toBe("brush");
    expect((await w.table("alone")).test).toBe("brush claude fable xhigh");
    // Supply a replacement for every remaining desk.
    const desks = (await d.api("GET", `${P("alone")}/teammates/brush/handover?scope=board`)).data.desks as { key: string }[];
    const takers = Object.fromEntries(desks.map((x) => [x.key, "claude"]));
    const deleted = await d.api("POST", `${P("alone")}/teammates/brush/delete`, { takers, scope: "board" });
    expect(deleted.status, deleted.data.error).toBe(200);
    expect((await w.table("alone")).test).toBe("claude claude - -");
    // The page sends every row back on each save: one whose teammate is gone doesn't stop it.
    expect((await d.api("PATCH", P("alone"), { name: "Alone", taskModels: rows })).status).toBe(200);
    // Only its effort step changed: the gone teammate's name stays.
    const stepped = await set({ ...rows, test: { ...rows.test, effortStep: 1 } });
    expect([stepped.status, stepped.data.taskModels?.test?.teammate, stepped.data.taskModels?.test?.effortStep]).toEqual([200, "brush", 1]);
    expect((await set(rows)).status).toBe(200);
    expect((await set({ ...rows, test: null })).data.taskModels ?? null).toBeNull();
  }, 120_000);

  test("another AI picked for a task that hasn't started takes the teammate away", async () => {
    const { d, P, meta } = w;
    const m = await w.main("plain");
    const first = (await m.task("First", { kind: "build", planKey: "f" })).data;
    const t = (await m.task("Waits", { kind: "build", dependsOn: [first.id] })).data;
    expect(t.teammate).toBe("claude");
    expect((await d.api("PATCH", `${P("plain")}/tickets/${t.id}`, { provider: "codex", model: null, effort: null })).data).toMatchObject({ provider: "codex", desk: { who: "codex" } });
    expect(meta("plain", t.id).teammate ?? null).toBeNull();
    m.free();
  }, 60_000);

  test("a feature's schedule with nobody picked runs as a copy of whoever is at the desk", async () => {
    const { d, P } = w;
    const m = await w.main("alone", { teammate: "reviewer" });
    m.free();
    const sc = (await d.api("POST", `${P("alone")}/schedules`, { name: "Daily", title: "Daily", body: "x", cron: "0 3 1 1 *", partOf: m.id })).data;
    const id = (await d.api("POST", `${P("alone")}/schedules/${sc.id}/run`, {})).data.entry.ticketId;
    expect((await view(d, "alone", id))).toMatchObject({ tool: true, parentId: m.id, teammate: "reviewer", teammatePrompt: "You are reviewer." });
  }, 60_000);

  test("follow-up work takes a teammate from its card", async () => {
    const { d, P } = w;
    const t = (await d.api("POST", `${P("alone")}/tickets`, { title: "Ran", body: "x", mode: "auto", status: "review", partOf: (await d.api("POST", `${P("alone")}/tickets`, { title: "Top", status: "review" })).data.id })).data;
    const at = `${P("alone")}/tickets/${t.id}/follow-up-work`;
    expect((await d.api("POST", at, { title: "More", body: "x", teammate: "ghost" })).status).toBe(404);
    expect((await d.api("POST", at, { title: "More", body: "x", teammate: "reviewer" })).data).toMatchObject({ kind: "build", tool: true, teammate: "reviewer" });
    const more = (await d.api("POST", at, { title: "Even more", body: "x" })).data;
    expect(more).toMatchObject({ kind: "build", tool: true, teammate: "claude" });
    expect([more.model ?? null, more.effort ?? null]).toEqual([null, null]);
  }, 60_000);
});

// On a daemon of its own: any other Codex run would report its usage as low again.
test("a task whose teammate is out of usage waits for it; one named on another AI starts; a review follows the desk", async () => {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-who-limit-"));
  const w = await start(root, (home, project) => board(home, project, "plain"));
  const { d, s } = w;
  try {
    const m = await w.main("plain");
    const a = (await d.api("POST", `${w.P("plain")}/tickets`, { title: "Codex runs out", body: "Work: LIMIT", provider: "codex", status: "ready", mode: "auto" })).data;
    await settled(d, "plain", a.id, (x) => x.outcome === "limit" && !x.running);
    const rests = (await m.task("Codex rests", { kind: "build", teammate: "codex" })).data;
    const x = await until(async () => { const v = await view(d, "plain", rests.id); return v.waitsForAi ? v : null; }, 20_000, "the wait");
    expect(x).toMatchObject({ running: false, waitsForAi: { provider: "codex", desk: true }, desk: { who: "codex", state: "rest" } });
    const goes = (await m.task("Claude goes", { kind: "build", teammate: "claude", body: `x ${s.set("goes", [{ summary: "Built." }])}` })).data;
    await until(() => s.runs("goes").length || null, 20_000, "its run");
    expect(goes.provider).toBe("claude");
    // A review follows the desk like any task.
    expect((await m.task("Review", { kind: "review" })).data).toMatchObject({ teammate: "claude", provider: "claude" });
    m.free();
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("only Codex: it does every task on its own settings, reviews too, with no special note", async () => {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-who-solo-"));
  const out = join(root, "signed-out.json");
  write(out, { signedOut: true });
  const w = await start(root, (home, project, claudeDir) => {
    board(home, project, "plain", { provider: "codex", codexModel: "gpt-6-luna" });
    write(join(claudeDir, ".fake-auth"), "out");
  }, { FAKE_AGY_STATE: out, FAKE_GROK_STATE: out });
  try {
    const m = await w.main("plain");
    for (const kind of KINDS) {
      const t = (await m.task(`A ${kind}`, { kind })).data;
      expect([kind, t.teammate, t.provider, t.model, t.effort ?? null, t.sameReviewer ?? null]).toEqual([kind, "codex", "codex", "gpt-6-luna", null, null]);
      if (kind === "review") expect((await w.d.api("GET", `${w.P("plain")}/tickets/${t.id}/comments`)).text).not.toContain("the same teammate that built the work reviews it");
    }
    m.free();
  } finally {
    await w.d.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

test("first shared starter preserves a legacy board-only starter until inheritance is chosen", async () => {
  const root = mkdtempSync(join(tmpdir(), "ck-contract-starter-"));
  const { d, P } = await start(root, (home, project) => {
    board(home, project, "plain");
    board(home, project, "local", { defaultTeammate: "painter" });
    write(join(home, "profiles", "local", "huddle-presets.json"), [mate("painter", {})]);
  });
  try {
    const starter = async () => (await d.api("GET", P("local") + "/teammates")).data.default;
    expect(await starter()).toBe("painter");
    const assign = async (scope: string, name: string) => d.api("POST", P("local") + "/teammates/default", { name, scope });
    expect((await assign("core", "claude")).status).toBe(200);
    expect(await starter()).toBe("painter");
    expect((await assign("inherit", "")).status).toBe(200);
    expect(await starter()).toBe("claude");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);

describe("saved choices", () => {
  let w: Awaited<ReturnType<typeof start>>;
  let root: string;
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "ck-choices-"));
    w = await start(root, (home, project) => {
      board(home, project, "plain");
      board(home, project, "local");
      write(join(home, "huddle-presets.json"), [mate("artist", {}), mate("reviewer", {})]);
      write(join(home, "profiles", "local", "huddle-presets.json"), [mate("artist", {})]);
    });
  }, 90_000);
  afterAll(async () => {
    await w?.d.stop();
    rmSync(root, { recursive: true, force: true });
  }, 30_000);
  const save = (shared: boolean, taskModels: object | null, expectedTaskModels?: object | null, slug = "plain") => {
    const patch = { taskModels, expectedTaskModels };
    return w.d.api("PATCH", w.P(slug), shared ? { teamDefaults: patch } : patch);
  };
  const read = async (slug = "plain") => (await w.d.api("GET", w.P(slug) + "?teamDefaults=1")).data;
  const named = { teammate: "artist", model: "haiku", effort: "low" };
  test("a board's own rows replace shared assignees until reset", async () => {
    expect((await save(true, { explore: named, review: named, design: named })).status).toBe(200);
    const local = { explore: { copy: true, model: "", effort: "" }, review: { model: "", effort: "", effortStep: 1 }, design: { copy: true, model: "", effort: "" } };
    expect((await save(false, local)).status).toBe(200);
    expect((await read()).board.taskModels).toEqual(local);
    const m = await w.main("plain");
    try {
      for (const kind of ["explore", "review", "design"] as const) {
        const t = (await m.task(kind, { kind })).data;
        expect(t.teammate).not.toBe("artist");
        expect(t.teammate).toBe("claude");
      }
      expect((await save(false, null)).status).toBe(200);
      expect((await m.task("Inherited", { kind: "explore" })).data).toMatchObject({ teammate: "artist" });
    } finally { m.free(); }
  }, 60_000);

  for (const shared of [false, true]) test(`independent edits and resets merge, competing edits conflict, shared=${shared}`, async () => {
    const design = { model: "", effort: "", effortStep: -1 };
    const build = { model: "", effort: "", effortStep: 1 };
    const rows = async () => (await read())[shared ? "shared" : "board"].taskModels;
    await save(shared, null);
    expect((await save(shared, { design }, null)).status).toBe(200);
    expect((await save(shared, { build }, null)).status).toBe(200);
    expect(await rows()).toEqual({ design, build });
    expect((await save(shared, { design: build }, null)).status).toBe(409);
    expect((await save(shared, null, { design })).status).toBe(200);
    expect(await rows()).toEqual({ build });
    expect((await save(shared, { design, build: design }, { design, build })).status).toBe(200);
    expect(await rows()).toEqual({ build: design });
  });

  test("global rename follows shared tasks after restart, leaving local names alone", async () => {
    const { d, P } = w;
    expect((await save(true, { design: named })).status).toBe(200);
    expect((await save(false, { design: named }, undefined, "local")).status).toBe(200);
    expect((await d.api("POST", P("plain") + "/huddle-presets/artist/rename", { name: "brush", scope: "global" })).status).toBe(200);
    d.kill("SIGTERM");
    await d.exited();
    await d.respawn();
    expect((await read("local")).board.taskModels.design.teammate).toBe("artist");
    expect((await read()).shared.taskModels.design.teammate).toBe("brush");
    expect((await d.api("POST", P("local") + "/huddle-presets/artist/rename", { name: "ink", scope: "board" })).status).toBe(200);
    expect((await read("local")).board.taskModels.design.teammate).toBe("ink");
    expect((await read()).shared.taskModels.design.teammate).toBe("brush");
    const m = await w.main("plain");
    try {
      expect((await m.task("Inherited", { kind: "design" })).data.teammate).toBe("brush");
    } finally { m.free(); }
  }, 60_000);
});

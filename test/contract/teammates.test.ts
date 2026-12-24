import { rollBackTeam, startLegacyDaemon } from "./legacy-team";
// Outside-in contract: every AI is an ordinary teammate (contracts/api.md "One list of teammates", contracts/data-files.md
// teammates.json and teammates-moved.json). An older data folder gets its AIs' own teammates once at start, without any
// board changing model or AI: cut off halfway, started again and again, with a damaged board file, with one board that
// has its own model, and on a Mac where only Codex is signed in. Runs, guests and the older settings use the teammates.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { schemaProblems } from "./schema";

const AT = "2026-11-01T00:00:00.000Z";
const write = (file: string, v: unknown) => writeFileSync(file, typeof v === "string" ? v : `${JSON.stringify(v, null, 2)}\n`);
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));

/** One board's folder as an older version left it; its project is a folder of its own. */
function board(home: string, project: string, slug: string, more: Record<string, unknown> = {}) {
  const dir = join(home, "profiles", slug);
  const path = join(project, slug);
  for (const p of [join(dir, "tickets"), path]) mkdirSync(p, { recursive: true });
  write(join(dir, "profile.json"), { name: slug, slug, path, baseBranch: "", createdAt: AT, ...more });
}

/** alpha: Codex with its own model and a twin; beta and gamma: as they come; delta: Claude on its own model. */
function oldFolder(home: string, project: string, alphaSetup = {}) {
  board(home, project, "alpha", { provider: "codex", codexModel: "gpt-6.1-sol", codexEffort: "high", helperProvider: "gemini", ...alphaSetup });
  board(home, project, "beta");
  board(home, project, "gamma");
  board(home, project, "delta", { model: "opus", effort: "high" });
  write(join(home, "huddle-presets.json"), [
    { name: "reviewer", prompt: "Review it.", provider: "claude", model: null, effort: null, providerPicked: true, gallery: null, mode: "tagged", workspace: "shared", lead: false, canEdit: false, addedBy: null, addedAt: null },
    { name: "reviewer-codex", prompt: "Review it.", provider: "codex", model: null, effort: null, providerPicked: true, gallery: null, mode: "tagged", workspace: "shared", lead: false, canEdit: false, addedBy: null, addedAt: null, twinOf: "reviewer" },
  ]);
  write(join(home, "avatars.json"), { claude: { animal: "cat", name: "Momo" } });
}

const botsFile = (d: Daemon) => join(d.home, "bots-v1", "active", "index.json");
const MARK = "teammates-moved.json";
const moved = (d: Daemon, left = 0) => until(() => existsSync(join(d.home, MARK)) && read(join(d.home, MARK)).left.length === left, 45_000, "the move").catch((e) => {
  throw new Error(`${e.message}\n${d.log().split("\n").filter((l) => /teammate|board .* keeps/.test(l)).join("\n")}`);
});
/** The files the move may touch, as they are. */
function touched(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (f: string) => { if (existsSync(join(home, f))) out[f] = readFileSync(join(home, f), "utf8"); };
  for (const f of readdirSync(home).filter((f) => /^(huddle-presets|teammates|avatars)/.test(f))) add(f);
  for (const s of readdirSync(join(home, "profiles"))) for (const f of readdirSync(join(home, "profiles", s)).filter((f) => /^(huddle-presets|profile)\.json/.test(f))) add(join("profiles", s, f));
  return out;
}
/** A file as the move sees it: a board's set-up check (`setupDetected`, run at every start) is not the move's. */
const same = (text: string) => {
  if (text === undefined) return text;
  const v = JSON.parse(text);
  if (v && !Array.isArray(v) && "setupDetected" in v) for (const k of ["copyFiles", "setupCommand", "setupDetected"]) delete v[k];
  return JSON.stringify(v);
};
const restart = async (d: Daemon) => {
  d.kill();
  await d.exited();
};
const people = async (d: Daemon, slug: string) => {
  const r = await d.api("GET", `/api/profiles/${slug}/teammates`);
  expect(r.status).toBe(200);
  return r.data;
};
const mate = (list: any, name: string) => list.teammates.find((t: any) => t.name === name);

describe("an older data folder", () => {
  let d: Daemon;
  let before: Record<string, string>;
  beforeAll(async () => {
    d = await startLegacyDaemon({ before: ({ home, project }) => {
      // The interrupted restart restores alpha's backup. Give it setup up front so detection
      // doesn't generate a new timestamp when that backup is restored.
      const setup = { copyFiles: [], setupCommand: "" };
      oldFolder(home, project, { ...setup, setupDetected: { at: AT, ...setup, setupFrom: [] } });
      before = touched(home);
    } });
    await moved(d);
  }, 90_000);
  afterAll(async () => { await d?.stop(); }, 30_000);

  test("every AI signed in or in use has its teammate, and no board changes model, AI or helper", async () => {
    const alpha = await people(d, "alpha");
    expect(alpha.default).toBe("codex");
    expect(alpha.teammates.map((t: any) => t.name)).toEqual(["codex", "claude", "gemini", "grok", "reviewer", "reviewer-codex"]);
    expect(mate(alpha, "codex")).toMatchObject({ aiOf: "codex", isDefault: true, scope: "board", canWork: true, restsTill: null, why: null, runsOn: { ai: "codex", aiName: "Codex", model: "gpt-6.1-sol", effort: "high" }, jobs: [] });
    expect(mate(alpha, "claude")).toMatchObject({ label: "Momo", face: { animal: "cat" }, scope: "global", runsOn: { ai: "claude", model: null } });
    const beta = await people(d, "beta");
    expect(beta.default).toBe("claude");
    expect(mate(beta, "codex").runsOn.model).toBeNull();
    const delta = await people(d, "delta");
    expect(mate(delta, "claude")).toMatchObject({ scope: "board", isDefault: true, runsOn: { model: "opus", effort: "high" } });
    expect(read(join(d.home, "teammates.json"))).toEqual({ default: "claude", jobs: { alerts: "claude", small: "claude" } });
    expect(read(join(d.home, "profiles", "alpha", "profile.json"))).toMatchObject({ provider: "codex", codexModel: "gpt-6.1-sol", codexEffort: "high", helperProvider: "gemini", defaultTeammate: "codex", teammateJobs: { small: "gemini" } });
    // Nothing was lost: every changed file has its old version next to it, the rest is byte for byte the same.
    const now = touched(d.home);
    for (const [f, text] of Object.entries(before)) {
      const bak = Object.keys(now).filter((k) => k.startsWith(`${f}.bak-`));
      if (same(now[f]) === same(text)) expect(bak).toEqual([]);
      else expect(bak.map((b) => same(now[b]))).toEqual([same(text)]);
    }
    expect(read(join(d.home, "huddle-presets.json")).some((p: any) => p.twinOf)).toBe(false);
    for (const f of ["huddle-presets.json", join("profiles", "alpha", "huddle-presets.json")]) expect(schemaProblems("huddle-presets.schema.json", read(join(d.home, f)), f)).toEqual([]);
    expect(schemaProblems("teammates.schema.json", read(join(d.home, "teammates.json")), "teammates.json")).toEqual([]);
    expect(schemaProblems("teammates-moved.schema.json", read(join(d.home, MARK)), MARK)).toEqual([]);
    expect(schemaProblems("profile.schema.json", read(join(d.home, "profiles", "alpha", "profile.json")), "profile.json")).toEqual([]);
    // Today's screens list the AIs themselves: they get no doubles.
    const old = (await d.api("GET", "/api/profiles/alpha/huddle-presets")).data.map((p: any) => p.name);
    expect(old).toEqual(["main", "reviewer", "reviewer-codex"]);
  }, 60_000);

  test("started again, and after a stop halfway, it ends the same", async () => {
    await until(() => existsSync(botsFile(d)), 45_000, "personal bots");
    const bots = read(botsFile(d));
    expect(bots).toMatchObject({ enabled: false, bots: [] });
    // Folder detection runs independently of the teammate move and the bot registry.
    await until(() => ["alpha", "beta", "gamma", "delta"].every((slug) =>
      read(join(d.home, "profiles", slug, "profile.json")).setupDetected?.at
    ), 45_000, "folder setup on all four boards");
    const done = touched(d.home);
    await restart(d);
    await d.respawn();
    await moved(d);
    expect(touched(d.home)).toEqual(done);
    expect(read(botsFile(d))).toEqual(bots);
    // As if the board had stopped before delta's own version, the settings and the default: the next start does the rest.
    await restart(d);
    for (const f of [MARK, "teammates.json", join("profiles", "delta", "huddle-presets.json")]) rmSync(join(d.home, f));
    write(join(d.home, "profiles", "alpha", "profile.json"), done[`${join("profiles", "alpha", "profile.json")}.bak-${/bak-(\d+)/.exec(Object.keys(done).join(" "))![1]}`]);
    await d.respawn();
    await moved(d);
    const { [MARK]: _a, ...now } = touched(d.home);
    const { [MARK]: _b, ...want } = done;
    expect(now).toEqual(want);
  }, 90_000);

  test("a ticket's run takes model and effort from the teammate at its desk, and its own pick first", async () => {
    const runs = () => (existsSync(d.env.FAKE_ARGS_FILE) ? readJsonl(d.env.FAKE_ARGS_FILE) : []) as any[];
    const run = async (title: string, more: Record<string, unknown> = {}) => {
      const n = runs().length;
      const r = await d.api("POST", "/api/profiles/delta/tickets", { title, body: "Do it.", status: "in_progress", ...more });
      expect(r.status).toBe(201);
      const l = await until(() => runs().slice(n).find((x) => !x.side && x.args.includes("--input-format")), 30_000, "the run");
      await until(async () => !(await d.api("GET", `/api/profiles/delta/tickets/${r.data.id}`)).data.running, 30_000, "its end");
      const arg = (k: string) => l.args[l.args.indexOf(k) + 1];
      return { model: arg("--model"), effort: arg("--effort"), l, id: r.data.id };
    };
    expect(await run("Plain")).toMatchObject({ model: "opus", effort: "high" });
    expect(await run("Own pick", { model: "haiku" })).toMatchObject({ model: "haiku", effort: "high" });
    // Saved in the Team list: the next run and the older settings page say the same.
    const s = await d.api("PUT", "/api/profiles/delta/huddle-presets/claude", { model: "sonnet", effort: "low", prompt: "Answer like a pirate.", scope: "board" });
    expect(s.status).toBe(200);
    expect((await d.api("GET", "/api/profiles/delta")).data).toMatchObject({ model: "sonnet", effort: "low" });
    const r = await run("After the save");
    expect(r).toMatchObject({ model: "sonnet", effort: "low" });
    expect(JSON.stringify(r.l)).toContain("Answer like a pirate.");
    // Changed in Settings: the teammate says the same.
    expect((await d.api("PATCH", "/api/profiles/delta", { model: "fable", effort: "medium" })).data).toMatchObject({ model: "fable", effort: "medium" });
    expect(mate(await people(d, "delta"), "claude").runsOn).toMatchObject({ model: "fable", effort: "medium" });
    expect(await run("After Settings")).toMatchObject({ model: "fable", effort: "medium" });
  }, 120_000);

  test("another default: new tickets sit with it and keep it; an old ticket stays where it is", async () => {
    const t0 = (await d.api("POST", "/api/profiles/gamma/tickets", { title: "Started before", body: "Do it.", status: "in_progress" })).data;
    await until(async () => (await d.api("GET", `/api/profiles/gamma/tickets/${t0.id}`)).data.outcome, 30_000, "the first run");
    const r = await d.api("POST", "/api/profiles/gamma/teammates/default", { name: "@reviewer" });
    expect(r.status).toBe(200);
    expect(r.data.default).toBe("reviewer");
    const t1 = (await d.api("POST", "/api/profiles/gamma/tickets", { title: "Started after", body: "Do it.", status: "in_progress" })).data;
    await until(async () => (await d.api("GET", `/api/profiles/gamma/tickets/${t1.id}`)).data.outcome, 30_000, "the second run");
    expect((await d.api("GET", `/api/profiles/gamma/tickets/${t1.id}`)).data).toMatchObject({ teammate: "reviewer", teammatePrompt: "Review it.", conversationProvider: "claude" });
    expect((await d.api("GET", `/api/profiles/gamma/tickets/${t0.id}`)).data.teammate).toBeUndefined();
    expect((await d.api("POST", "/api/profiles/gamma/teammates/default", { name: "nobody" }))).toMatchObject({ status: 404, data: { error: 'no teammate "nobody" on this board' } });
    expect((await d.api("POST", "/api/profiles/gamma/teammates/default", {}))).toMatchObject({ status: 400 });
    expect((await d.api("POST", "/api/profiles/gamma/teammates/default", { name: "claude" }, { "x-ckanban-run": `gamma/${t1.id}` })).status).toBe(403);
    // Codex as the default in the older settings: Codex's teammate.
    expect((await d.api("PATCH", "/api/profiles/gamma", { provider: "codex" })).data).toMatchObject({ provider: "codex", defaultTeammate: "codex" });
    expect((await people(d, "gamma")).default).toBe("codex");
  }, 90_000);

  test("@codex finds Codex's teammate after a rename, and a deleted one is made again by a mention", async () => {
    const t = (await d.api("POST", "/api/profiles/beta/tickets", { title: "Ask", body: "Look.", status: "review" })).data;
    const ask = async (text: string, id = t.id) => {
      const v = await d.api("POST", `/api/profiles/beta/tickets/${id}/chat`, { text });
      expect(v.status).toBe(202);
      return until(async () => {
        const g = (await d.api("GET", `/api/profiles/beta/tickets/${id}/guests`)).data.turns.find((x: any) => x.id === v.data.guestTurn);
        return g && ["done", "failed"].includes(g.status) ? g : null;
      }, 40_000, "the answer");
    };
    expect(await ask("@codex hello")).toMatchObject({ status: "done", key: "codex", ai: "codex", resumed: false });
    const r = await d.api("POST", "/api/profiles/beta/huddle-presets/codex/rename", { name: "hoot" });
    expect(r.status).toBe(200);
    for (const m of ["@codex again", "@hoot again"]) expect(await ask(m)).toMatchObject({ status: "done", key: "codex", ai: "codex", resumed: true });
    expect(mate(await people(d, "beta"), "hoot")).toMatchObject({ aiOf: "codex", label: "Codex" });
    // What the board remembers: a ticket on Codex and a visit in another chat both get it.
    expect((await d.api("POST", "/api/profiles/beta/memory", { text: "Owls look twice." })).status).toBe(201);
    const told = () => readFileSync(d.env.FAKE_CODEX_LOG!, "utf8").split("Owls look twice.").length - 1;
    const n = (await d.api("POST", "/api/profiles/beta/tickets", { title: "On Codex", body: "Do it.", status: "in_progress", provider: "codex" })).data;
    await until(async () => { const x = (await d.api("GET", `/api/profiles/beta/tickets/${n.id}`)).data; return x.outcome && !x.running; }, 40_000, "the run's end");
    expect(told()).toBe(1);
    const t2 = (await d.api("POST", "/api/profiles/beta/tickets", { title: "Ask there", body: "Look.", status: "review" })).data;
    expect(await ask("@codex hello", t2.id)).toMatchObject({ status: "done", key: "codex" });
    expect(told()).toBe(2);
    // Its desk, and the board it is the default on, need somebody else first.
    expect((await d.api("DELETE", "/api/profiles/beta/huddle-presets/hoot?scope=global")).status).toBe(409);
    const left = (await d.api("GET", "/api/profiles/beta/teammates/hoot/handover")).data;
    const takers = Object.fromEntries([...left.jobs, ...left.desks].map((i: any) => [i.key, i.suggested]));
    const gone = await d.api("POST", "/api/profiles/beta/teammates/hoot/delete", { takers, default: left.default.suggested });
    expect([gone.status, gone.data.error]).toEqual([200, undefined]);
    expect(mate(await people(d, "beta"), "codex")).toBeUndefined();
    expect(await ask("@codex still there?")).toMatchObject({ status: "done", key: "codex", resumed: true });
    expect(mate(await people(d, "beta"), "codex")).toMatchObject({ aiOf: "codex", scope: "global" });
  }, 120_000);

  test("an AI's new name is its teammate's, both ways", async () => {
    expect((await d.api("PUT", "/api/avatars/gemini/name", { name: "Gem" })).status).toBe(200);
    expect(mate(await people(d, "beta"), "gemini").label).toBe("Gem");
    expect((await d.api("PUT", "/api/profiles/beta/huddle-presets/gemini", { label: "Nova", does: "Draws pictures", scope: "global" })).status).toBe(200);
    expect(mate(await people(d, "beta"), "gemini")).toMatchObject({ label: "Nova", does: "Draws pictures" });
    expect((await d.api("GET", "/api/avatars")).data.gemini).toMatchObject({ name: "Nova" });
    // Cleared: the older screens' name goes too.
    expect((await d.api("PUT", "/api/profiles/beta/huddle-presets/gemini", { label: null, scope: "global" })).status).toBe(200);
    expect((await d.api("GET", "/api/avatars")).data.gemini?.name).toBeUndefined();
  }, 30_000);
});

describe("the user's own teammates at the desk", () => {
  let d: Daemon;
  const own = (name: string, more: object) => ({ name, prompt: `I am ${name}.`, provider: "claude", model: "sonnet", effort: "low", providerPicked: true, gallery: null, mode: "tagged", workspace: "shared", lead: false, canEdit: false, addedBy: null, addedAt: null, ...more });
  beforeAll(async () => {
    d = await startLegacyDaemon({
      env: { FAKE_ENV_PREFIXES: "CKANBAN_TICKET" },
      before: ({ home, project }) => {
        for (const b of ["ren", "old", "new", "main", "late", "sub"]) board(home, project, b, { model: "opus", effort: "high" });
        const ticket = (id: string, head: string) => {
          mkdirSync(join(home, "profiles", "sub", "tickets", id), { recursive: true });
          write(join(home, "profiles", "sub", "tickets", id, "ticket.md"), `---\nid: ${id}\ntitle: T\nstatus: backlog\norder: 1\ncreatedAt: "${AT}"\nupdatedAt: "${AT}"\n${head}---\nDo it.\n`);
        };
        ticket("t_20261101_main", "main: true\nteammate: oldie\nteammatePrompt: I am oldie.\n");
        ticket("t_20261101_step", "partOf: t_20261101_main\nprovider: codex\n");
        write(join(home, "huddle-presets.json"), [own("critic", {}), own("oldie", { provider: null, providerPicked: false })]);
      },
    });
    await moved(d);
  }, 90_000);
  afterAll(async () => { await d?.stop(); }, 30_000);
  const runsOf = (id: string) => (existsSync(d.env.FAKE_ARGS_FILE) ? (readJsonl(d.env.FAKE_ARGS_FILE) as any[]) : [])
    .filter((c) => !c.side && c.args.includes("--input-format") && (c.env?.CKANBAN_TICKET ?? "").endsWith(`/${id}`));
  const pick = (c: any) => ({ model: c.args[c.args.indexOf("--model") + 1], effort: c.args[c.args.indexOf("--effort") + 1] });
  const start = async (b: string, title: string, more: object = {}) => {
    const r = await d.api("POST", `/api/profiles/${b}/tickets`, { title, body: "Do it.", status: "in_progress", ...more });
    expect(r.status).toBe(201);
    await until(async () => { const t = (await d.api("GET", `/api/profiles/${b}/tickets/${r.data.id}`)).data; return t.outcome && !t.running; }, 40_000, "the run's end");
    return r.data.id as string;
  };
  const makeDefault = async (b: string, name: string) => expect((await d.api("POST", `/api/profiles/${b}/teammates/default`, { name })).status).toBe(200);

  test("a ticket keeps its teammate's model after the teammate is renamed", async () => {
    await makeDefault("ren", "critic");
    const id = await start("ren", "Kept");
    expect(pick(runsOf(id)[0])).toEqual({ model: "sonnet", effort: "low" });
    expect((await d.api("POST", "/api/profiles/ren/huddle-presets/critic/rename", { name: "judge" })).status).toBe(200);
    expect(schemaProblems("huddle-presets.schema.json", read(join(d.home, "huddle-presets.json")), "huddle-presets.json")).toEqual([]);
    expect((await d.api("POST", `/api/profiles/ren/tickets/${id}/chat`, { text: "go on" })).status).toBeLessThan(300);
    expect(pick(await until(() => runsOf(id)[1], 30_000, "the second run"))).toEqual({ model: "sonnet", effort: "low" });
  }, 120_000);

  test("a ticket made before a rename and started after it stays with the one it started with", async () => {
    const made = (await d.api("POST", "/api/profiles/late/tickets", { title: "Waiting", body: "Do it.", status: "backlog" })).data.id;
    expect((await d.api("POST", "/api/profiles/late/huddle-presets", { name: "judge2", prompt: "Old one.", provider: "claude", model: "sonnet", effort: "low" })).status).toBe(201);
    expect((await d.api("POST", "/api/profiles/late/huddle-presets/judge2/rename", { name: "umpire" })).status).toBe(200);
    expect((await d.api("POST", "/api/profiles/late/huddle-presets", { name: "judge2", prompt: "New one.", provider: "claude", model: "haiku", effort: "low" })).status).toBe(201);
    await makeDefault("late", "judge2");
    expect((await d.api("PATCH", `/api/profiles/late/tickets/${made}`, { status: "in_progress" })).status).toBe(200);
    const ended = async () => { const t = (await d.api("GET", `/api/profiles/late/tickets/${made}`)).data; return t.outcome && !t.running ? t : null; };
    const t = await until(ended, 40_000, "the first run's end");
    expect(schemaProblems("ticket.schema.json", t, "ticket").filter((p) => p.includes("teammate"))).toEqual([]);
    expect((await d.api("POST", `/api/profiles/late/tickets/${made}/chat`, { text: "go on" })).status).toBeLessThan(300);
    await until(() => runsOf(made)[1], 30_000, "the second run");
    expect(runsOf(made).map((r) => pick(r).model)).toEqual(["haiku", "haiku"]);
  }, 120_000);

  test("a step that picked Codex gets no words from its main ticket's Claude teammate", async () => {
    const id = "t_20261101_step";
    expect((await d.api("PATCH", `/api/profiles/sub/tickets/${id}`, { status: "in_progress" })).status).toBe(200);
    const t = await until(async () => { const x = (await d.api("GET", `/api/profiles/sub/tickets/${id}`)).data; return x.outcome && !x.running ? x : null; }, 40_000, "the step's end");
    expect(t.conversationProvider).toBe("codex");
    const log = readFileSync(d.env.FAKE_CODEX_LOG!, "utf8");
    expect(log).toContain("turn/start");
    expect(log).not.toContain("I am oldie.");
  }, 60_000);

  test("an older default saved without an AI gives its model and effort to runs", async () => {
    await makeDefault("old", "oldie");
    const list = await people(d, "old");
    expect(mate(list, "oldie").runsOn).toMatchObject({ ai: "claude", model: "sonnet", effort: "low" });
    const id = await start("old", "Older");
    expect(pick(runsOf(id)[0])).toEqual({ model: "sonnet", effort: "low" });
    expect((await d.api("GET", `/api/profiles/old/tickets/${id}`)).data.teammate).toBe("oldie");
  }, 90_000);

  test("a new teammate under an AI's name changes nothing on any board", async () => {
    const r = await d.api("POST", "/api/profiles/new/huddle-presets", { name: "claude", prompt: "Talk like a pirate.", provider: "claude", model: "haiku", scope: "global" });
    expect(r).toMatchObject({ status: 409, data: { error: "@claude is Claude's own teammate; pick another name" } });
    const run = runsOf(await start("main", "Plain"))[0];
    expect(pick(run)).toEqual({ model: "opus", effort: "high" });
    expect(JSON.stringify(run)).not.toContain("pirate");
  }, 90_000);
});

test("a board with a damaged file waits, the others move, and it follows once it is right again", async () => {
  const d = await startLegacyDaemon({ before: ({ home, project }) => { oldFolder(home, project); write(join(home, "profiles", "alpha", "huddle-presets.json"), "[{ oops"); } });
  try {
    await moved(d, 1);
    expect(read(join(d.home, MARK)).left).toEqual(["alpha"]);
    expect(readFileSync(join(d.home, "profiles", "alpha", "huddle-presets.json"), "utf8")).toBe("[{ oops");
    expect(d.log()).toContain("board alpha keeps its old AI settings for now");
    expect((await people(d, "delta")).default).toBe("claude");
    // A save for all boards leaves its settings alone, and it can't get a default yet.
    const settings = read(join(d.home, "profiles", "alpha", "profile.json"));
    expect((await d.api("PUT", "/api/profiles/delta/huddle-presets/claude", { effort: "low", scope: "global" })).status).toBe(200);
    expect(same(JSON.stringify(read(join(d.home, "profiles", "alpha", "profile.json"))))).toBe(same(JSON.stringify(settings)));
    expect(await people(d, "alpha")).toMatchObject({ default: null });
    expect((await d.api("POST", "/api/profiles/alpha/teammates/default", { name: "reviewer" })).status).toBe(409);
    await restart(d);
    write(join(d.home, "profiles", "alpha", "huddle-presets.json"), []);
    await d.respawn();
    await moved(d);
    await rollBackTeam(d);
    expect(mate(await people(d, "alpha"), "codex")).toMatchObject({ isDefault: true, runsOn: { model: "gpt-6.1-sol", effort: "high" } });
  } finally {
    await d.stop();
  }
}, 120_000);

test("only Codex signed in: Codex is the default, and Claude has no teammate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ck-contract-solo-"));
  const out = join(dir, "signed-out.json");
  write(out, { signedOut: true });
  const d = await startLegacyDaemon({
    env: { FAKE_AGY_STATE: out, FAKE_GROK_STATE: out },
    before: ({ home, project, claudeDir }) => { board(home, project, "solo"); write(join(claudeDir, ".fake-auth"), "out"); },
  });
  try {
    await moved(d);
    const list = await people(d, "solo");
    expect(list).toMatchObject({ default: "codex" });
    expect(list.teammates.map((t: any) => t.name)).not.toContain("claude");
    expect(read(join(d.home, "profiles", "solo", "profile.json")).provider).toBe("codex");
    expect(read(join(d.home, "teammates.json"))).toEqual({ default: "codex", jobs: { alerts: "codex", small: "codex" } });
  } finally {
    await d.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

test("a new data folder has no teammates, says so cleanly, and stays as it is", async () => {
  const d = await startDaemon();
  try {
    expect(read(join(d.home, MARK))).toMatchObject({ teammates: 0, boards: 0, left: [] });
    expect((await d.api("POST", "/api/profiles", { name: "Fresh", path: d.project })).status).toBe(201);
    // Nobody does the jobs yet: the board's older settings do.
    const none = { defaultProblem: null, default: null, coreRevision: 1, coreAgent: null, boardOverride: null, legacyOwners: [], needsFirst: true, teammates: [], jobs: ["alerts", "small"].map((id) => expect.objectContaining({ id, who: null, off: expect.stringContaining(id === "alerts" ? "to watch alerts" : "Claude, Codex or Grok") })) };
    expect(await people(d, "fresh")).toEqual(none);
    expect(read(botsFile(d))).toMatchObject({ upgraded: false, bots: [] });
    await restart(d);
    await d.respawn();
    expect(await people(d, "fresh")).toEqual(none);
    expect(read(botsFile(d))).toMatchObject({ upgraded: false, bots: [] });
    expect((await d.api("GET", "/api/profiles/nope/teammates")).status).toBe(404);
  } finally {
    await d.stop();
  }
}, 60_000);

test("setup on a plain folder with only Codex: a ticket before setup and the first teammate's both run on Codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ck-contract-first-"));
  const out = join(dir, "signed-out.json"), plain = join(dir, "plain");
  write(out, { signedOut: true });
  mkdirSync(plain);
  writeFileSync(join(plain, "notes.txt"), "hello\n");
  const d = await startLegacyDaemon({ env: { FAKE_AGY_STATE: out, FAKE_GROK_STATE: out }, before: ({ claudeDir }) => write(join(claudeDir, ".fake-auth"), "out") });
  try {
    expect((await d.api("POST", "/api/profiles", { name: "Plain", path: plain })).status).toBe(201);
    const B = "/api/profiles/plain";
    const ran = async (id: string) => {
      await until(async () => (await d.api("GET", `${B}/tickets/${id}`)).data.status === "review", 30_000, "the run");
      return (await d.api("GET", `${B}/tickets/${id}`)).data;
    };
    // The board looks at the sign-ins by itself soon after it starts.
    const ready = async () => (await d.api("GET", `${B}/teammate-gallery`)).data.ais.filter((a: any) => a.ready).map((a: any) => a.id).join();
    await until(async () => (await ready()) === "codex", 30_000, "only Codex signed in");
    // "Look around the board first", then a ticket: nobody picked an AI, and Claude isn't set up.
    const early = await d.api("POST", `${B}/tickets`, { title: "Early", status: "ready", mode: "auto" });
    expect(await ran(early.data.id)).toMatchObject({ conversationProvider: "codex" });
    // A run can't set the board up.
    expect((await d.api("POST", `${B}/teammates/first`, { ai: "codex" }, { "x-ckanban-run": `plain/${early.data.id}` })).status).toBe(403);
    const made = await d.api("POST", `${B}/teammates/first`, { ai: "codex", name: "Rusty" });
    expect(made).toMatchObject({ status: 201, data: { default: "rusty", needsFirst: false, teammates: [{ name: "rusty", label: "Rusty", aiOf: "codex", isDefault: true }] } });
    expect((await d.api("POST", `${B}/teammates/first`, { ai: "codex" })).status).toBe(409);
    const t = await d.api("POST", `${B}/tickets`, { title: "First", status: "ready", mode: "auto", teammate: "rusty" });
    expect(t.status).toBe(201);
    expect(await ran(t.data.id)).toMatchObject({ conversationProvider: "codex", desk: { who: "rusty" } });
    expect((await d.api("POST", `${B}/tickets`, { title: "x", teammate: "nobody" })).status).toBe(404);
  } finally {
    await d.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

test("core changes affect only future tickets, including after resetting a board override", async () => {
  const d = await startLegacyDaemon({ before: ({ home, project }) => oldFolder(home, project) });
  try {
    await moved(d);
    const pick = async (scope: string, name: string) => {
      const r = await d.api("POST", "/api/profiles/alpha/teammates/default", { scope, name });
      expect(r.status).toBe(200);
      return r.data;
    };
    const ticket = async (title: string, more = {}) => {
      const r = await d.api("POST", "/api/profiles/alpha/tickets", { title, body: "Work", status: "backlog", ...more });
      expect(r.status).toBe(201);
      return r.data;
    };
    const old = await ticket("Before");
    await pick("core", "claude");
    expect((await people(d, "alpha")).default).toBe("claude");
    const inherited = await ticket("Inherited");
    expect(inherited.provider).toBe("claude");
    expect((await ticket("Explicit", { provider: "codex" })).provider).toBe("codex");
    expect((await ticket("Named", { teammate: "reviewer" })).teammate).toBe("reviewer");
    await pick("board", "reviewer");
    await pick("core", "codex");
    expect((await people(d, "beta")).default).toBe("codex");
    expect(await ticket("Board")).toMatchObject({ teammate: "reviewer", teammatePrompt: "Review it." });
    await pick("inherit", "");
    expect((await ticket("Reset")).provider).toBe("codex");
    for (const t of [old, inherited]) {
      const now = (await d.api("GET", `/api/profiles/alpha/tickets/${t.id}`)).data;
      expect(now.provider).toBe(t.provider);
      expect(now.teammate).toBe(t.teammate);
    }
  } finally {
    await d.stop();
  }
}, 90_000);

for (const state of ["doing", "undoing"]) {
  test(`first bot snapshot waits for teammate recovery (${state})`, async () => {
    const undo = state === "undoing";
    const pending = (home: string) => join(home, "teammates-deleted");
    const d = await startDaemon({
      env: undo ? {} : { CKANBAN_TEST_FAIL_DELETED_MARK: "editor" },
      before: ({ home, project }) => {
        board(home, project, "red", { teammateJobs: { small: undo ? "fox" : "editor" } });
        write(join(home, MARK), { left: [] });
        const row = { name: "editor", prompt: "Review it.", provider: "claude" };
        write(join(home, "huddle-presets.json"), [
          { name: "fox", aiOf: "codex", provider: "codex", account: "home" },
          { name: "claude", aiOf: "claude", provider: "claude" },
          ...(undo ? [] : [row]),
        ]);
        mkdirSync(join(home, "huddle-notes"));
        write(join(home, "huddle-notes/fox.md"), "Private note");
        mkdirSync(pending(home));
        write(join(pending(home), "cut.json"), {
          id: "cut", at: new Date().toISOString(), state, applied: undo, board: "red", level: "global", name: "editor",
          plan: { rows: [{ board: null, row }], picks: [{ board: "red", key: "small", was: "editor", now: "fox" }], squads: [] },
          desks: [], schedules: [],
        });
        if (undo) chmodSync(pending(home), 0o555);
      },
    });
    const record = join(pending(d.home), "cut.json");
    const active = join(d.home, "bots-v1/active");
    const owner = () => read(join(active, "backup/profiles/red/profile.json")).teammateJobs.small;
    try {
      // Either publication or an explicit deferral ends this startup attempt.
      await until(() => existsSync(botsFile(d)) || d.log().includes("bot setup deferred"), 45_000, "bot setup decision");
      expect(d.log()).toContain(undo ? "isn't back yet" : "CKANBAN_TEST_FAIL_DELETED_MARK");
      const interrupted = read(record);
      expect(interrupted.state).toBe(state);
      expect(existsSync(botsFile(d)) ? { owner: owner(), bots: read(botsFile(d)).bots } : null).toBeNull();
      await restart(d);
      chmodSync(pending(d.home), 0o755);
      delete d.env.CKANBAN_TEST_FAIL_DELETED_MARK;
      await d.respawn();
      await until(() => existsSync(botsFile(d)), 45_000, "recovered bot setup");
      if (undo) expect(existsSync(record)).toBe(false);
      else expect(read(record).state).toBe("done");
      expect(owner()).toBe(undo ? "editor" : "fox");
      const index = read(botsFile(d));
      // Put back, it is a teammate the user made; deleted, it stays gone.
      expect(index.bots.map((b: any) => b.origin ?? b.from.name)).toEqual(["codex", "claude", ...(undo ? ["editor"] : [])]);
      const [fox, claude] = index.bots;
      expect(fox.id).not.toBe(claude.id);
      expect(fox.profile.agent).not.toHaveProperty("account");
      expect(read(join(active, "backup/huddle-presets.json")).find((r: any) => r.name === "fox").account).toBe("home");
      // What only it knew is in the shared memory, for every teammate.
      const facts = () => read(join(d.home, "memory-facts.json")).facts.map((f: any) => f.text);
      expect(facts()).toEqual(["Private note"]);
      const note = join(active, fox.id, "soul.json");
      await restart(d);
      const edited = { revision: 2, text: "Edited later" };
      write(note, edited);
      // A later failed recovery must leave the active generation alone.
      write(record, { ...interrupted, state: "undoing" });
      chmodSync(pending(d.home), 0o555);
      await d.respawn();
      await until(() => d.log().split("bot setup deferred").length === 3, 45_000, "second deferral with active store");
      expect(read(botsFile(d))).toEqual(index);
      expect(read(note)).toEqual(edited);
      expect(facts()).toEqual(["Private note"]);
    } finally {
      chmodSync(pending(d.home), 0o755);
      await d.stop();
    }
  }, 150_000);
}

test("a deletion successfully rolled back at startup allows the first bot snapshot", async () => {
  const d = await startDaemon({
    before: ({ home, project }) => {
      board(home, project, "red");
      write(join(home, MARK), { left: [] });
      const red = join(home, "profiles/red");
      const row = { name: "editor", prompt: "Review it.", provider: "claude" };
      write(join(red, "huddle-presets.json"), [row]);
      mkdirSync(join(home, "teammates-deleted"));
      write(join(home, "teammates-deleted/cut.json"), {
        id: "cut", at: new Date().toISOString(), state: "doing", board: "red", level: "board", name: "editor",
        plan: { rows: [{ board: "red", row }], picks: [], squads: [] }, desks: [], schedules: [],
      });
      // Removing the row fails. Rollback can keep it and retire the record.
      chmodSync(red, 0o555);
    },
  });
  try {
    await until(() => existsSync(botsFile(d)) || d.log().includes("bot setup deferred"), 45_000, "bot setup after rollback");
    expect(d.log()).toContain("deleting @editor can't be finished");
    expect(existsSync(join(d.home, "teammates-deleted/cut.json"))).toBe(false);
    expect(read(join(d.home, "bots-v1/active/backup/profiles/red/huddle-presets.json"))[0].name).toBe("editor");
  } finally {
    chmodSync(join(d.home, "profiles/red"), 0o755);
    await d.stop();
  }
}, 90_000);

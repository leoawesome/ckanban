import { phone, writeRemoteJson } from "./phone";
import { startMcp } from "./mcp";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, startDaemon, until } from "./daemon";
import { readJsonl, parseTicketFile } from "./files";
import { events, Scripts, scriptDir, view } from "./runs";
import { schemaProblems } from "./schema";

const p = "/api/profiles/red";
const write = (path: string, x: unknown) => writeFileSync(path, JSON.stringify(x));

async function switchAgent(d: Daemon, id: string, provider: string, name?: string) {
  writeRemoteJson(d.home, true);
  const post = async (path = "", body = {}) => {
    const r = await phone(d, "POST", p + "/bot-homes/" + id + path, body);
    expect(r.status, r.text).toBe(200);
    return r.data;
  };
  const { revision, profile } = await post();
  const change = { revision, profile: { ...profile, name: name ?? profile.name, agent: { provider, model: null, effort: null } } };
  const confirm = await post("/preview", change);
  await post("/save", { ...change, confirm });
}

test("fresh setup, cross-board edits, task creation, restart, paused manual fire and empty Team", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-task-"));
  const scripts = new Scripts(scriptDir(root));
  const d = await startDaemon({ env: { FAKE_SCRIPT_DIR: scripts.dir, CKANBAN_TICK_MS: "350" } });
  const get = async (path: string) => (await d.api("GET", path)).data;
  const people = () => get(p + "/teammates");
  const post = async (path: string, fields: object) => {
    const r = await d.api("POST", p + path, fields);
    if (r.status >= 300) throw Error(path + JSON.stringify(r.data));
    return r.data;
  };
  const meta = (id: string) => parseTicketFile(readFileSync(join(d.home, "profiles/red/tickets", id, "ticket.md"), "utf8")).meta;
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh store");
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    expect(await people()).toMatchObject({ needsFirst: true, teammates: [] });
    const first = await post("/teammates/first", { ai: "claude", name: "Pip" });
    const id = first.default;
    expect((await d.api("PUT", "/api/avatars/claude", { animal: "owl" })).status).toBe(409);
    expect(first.teammates[0].face).toEqual({ animal: "frog", tile: "navy" });
    const face = await d.api("PUT", "/api/avatars/" + id + "/teammate", {
      slug: "red", expectedFace: first.teammates[0].face, editTarget: (await people()).teammates[0].editTarget, look: { animal: "owl" },
    });
    expect(face.status, face.text).toBe(200);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect((await get("/api/profiles/blue/teammates")).default).toBe(id);
    const made = await post("/tickets", { title: "Saved", mode: "auto" });
    expect(meta(made.id)).toMatchObject({ teammate: id, provider: "claude" });
    const schedule = await post("/schedules", { name: "Daily", title: "Daily", body: "Check", enabled: false, cron: "0 9 * * *", teammate: id });
    const manage = async (action: string, name: string, more = {}) =>
      post("/teammates/manage", { action, scope: "global", name, revision: (await people()).coreRevision, ...more });
    const gate = scripts.gate("main");
    const main = await post("/tickets", { title: "Main", body: scripts.set("main", [{ waitFile: gate.file }]), mode: "auto" });
    try {
      await d.api("PATCH", p + "/tickets/" + main.id, { status: "ready" });
      await until(async () => (await view(d, "red", main.id)).status === "in_progress", 20000, "main started");
      const task = (teammate: string) =>
        d.api("POST", p + "/tickets", { title: "Build", body: "Work", kind: "build", teammate }, { "x-ckanban-run": "red/" + main.id });
      expect((await task("claude")).status).toBe(404);
      expect((await task(id)).data).toMatchObject({ teammate: id, provider: "claude" });
    } finally {
      gate.release();
    }
    await manage("rename", id, { newName: "fox" });
    await switchAgent(d, id, "codex");
    expect((await people()).teammates[0]).toMatchObject({ botId: id, origin: null, face: { animal: "owl" } });
    const added = (await post("/teammates/create", { name: "pip", provider: "claude", scope: "global" })).teammate.name;
    expect(added).not.toBe(id);
    expect((await get("/api/profiles/blue/teammates")).teammates.map((r: any) => r.botId)).toContain(added);
    expect(await post("/tickets", { title: "New" })).toMatchObject({ teammate: id, provider: "codex" });
    expect((await d.api("POST", p + "/tickets", { title: "Pinned", provider: "claude" })).status).toBe(409);
    expect(await post("/tickets", { title: "Pinned", provider: "claude", teammate: added })).toMatchObject({ teammate: added });
    expect((await d.api("PATCH", p + "/tickets/" + made.id, { provider: "claude" })).status).toBe(409);
    expect((await d.api("POST", p + "/schedules", { name: "Raw", title: "Raw", body: "Work", cron: "0 9 * * *", provider: "codex" })).status).toBe(409);
    expect((await d.api("POST", p + "/tickets", { title: "Wrong", teammate: "pip" })).status).toBe(404);
    await manage("hide", id);
    expect((await d.api("PATCH", p + "/schedules/" + schedule.id, { name: "Later", teammate: id })).data).toMatchObject({
      enabled: false,
      teammate: id,
    });
    expect((await d.api("POST", p + "/tickets", { title: "Hidden", teammate: id })).status).toBe(404);
    d.kill();
    await d.respawn();
    expect(await view(d, "red", made.id)).toMatchObject({ teammate: id, provider: "codex" });
    expect(schemaProblems("ticket.schema.json", { ...meta(made.id), body: "" }, made.id)).toEqual([]);
    // A queued desk follows its teammate’s current Agent, even after hiding it and restarting.
    expect((await d.api("PATCH", p + "/tickets/" + made.id, { status: "ready" })).status).toBe(200);
    await until(async () => (await view(d, "red", made.id)).outcome, 30000, "saved ticket completed");
    expect(meta(made.id)).toMatchObject({ teammate: id, conversationProvider: "codex" });
    const fire = await post("/schedules/" + schedule.id + "/run", {});
    expect(fire.entry.kind).toBe("fired");
    expect(meta(fire.entry.ticketId)).toMatchObject({ teammate: id, provider: "codex" });
    await manage("hide", added);
    expect(await people()).toMatchObject({ needsFirst: false, teammates: [] });
    expect((await d.api("POST", p + "/teammates/first", { ai: "claude" })).status).toBe(409);
    await manage("restore", id);
    expect((await people()).teammates[0].handle).toBe("fox");
  } finally {
    await d.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);

test("an upgrade brings a teammate the user made along, and work saved under the old name goes on with it", async () => {
  const d = await startDaemon({
    env: { CKANBAN_TICK_MS: "300" },
    before: ({ home, project }) => {
      const path = join(home, "profiles/red");
      mkdirSync(join(path, "tickets"), { recursive: true });
      mkdirSync(join(path, "schedules"));
      write(join(path, "profile.json"), { name: "Red", slug: "red", path: project, baseBranch: "", createdAt: new Date().toISOString() });
      for (const [id, owner] of [
        ["t_20261101_old1", "teammate: editor\nprovider: claude\nteammatePrompt: First words"],
        ["t_20261101_old2", "provider: claude"],
        ["t_20261101_old3", ""],
      ]) {
        const dir = join(path, "tickets", id);
        mkdirSync(dir);
        writeFileSync(
          join(dir, "ticket.md"),
          `---\nid: ${id}\ntitle: ${id}\nstatus: backlog\nmode: auto\norder: 1\ncreatedAt: "2026-11-01T00:00:00.000Z"\nupdatedAt: "2026-11-01T00:00:00.000Z"\n${owner}\n---\nDo it.\n`,
        );
      }
      write(join(home, "huddle-presets.json"), [
        { name: "fox", aiOf: "claude", provider: "claude" },
        { name: "editor", label: "Editor", provider: "claude", providerPicked: true, prompt: "Edit only", model: "sonnet", effort: "high" },
      ]);
      for (const [id, teammate, enabled] of [
        ["due00one", "editor", true],
        ["off00one", "editor", false],
        ["gone0one", "gone", false],
      ] as const) {
        write(join(path, "schedules", id + ".json"), {
          id,
          teammate,
          enabled,
          title: id,
          name: id,
          body: "Work",
          cron: "0 9 * * *",
          mode: "auto",
          createdAt: new Date().toISOString(),
          nextRunAt: new Date(Date.now() - 2000).toISOString(),
        });
      }
    },
  });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 45000, "upgraded");
    const team = (await d.api("GET", p + "/teammates")).data;
    expect(team.teammates).toMatchObject([
      { origin: "claude", handle: "fox" },
      { origin: null, handle: "editor", runsOn: { ai: "claude", model: "sonnet", effort: "high" } },
    ]);
    const editor = team.teammates[1].botId;
    const schedules = async () => (await d.api("GET", p + "/schedules")).data;
    await until(async () => (await schedules()).find((s: any) => s.id === "due00one")?.lastFiredAt, 20000, "due");
    expect((await schedules()).find((s: any) => s.id === "off00one").lastFiredAt).toBeFalsy();
    const run = async (id: string) => (await d.api("POST", p + "/schedules/" + id + "/run", {})).data.entry;
    const entry = await run("off00one");
    expect(entry.kind).toBe("fired");
    const old = () => view(d, "red", entry.ticketId);
    await until(async () => (await old()).outcome, 30000, "old owner completed");
    expect(await old()).toMatchObject({ teammate: editor, provider: "claude", model: "sonnet", effort: "high" });
    expect(JSON.stringify(readJsonl(d.env.FAKE_ARGS_FILE))).toContain("Edit only");
    const claude = team.teammates.find((r: any) => r.runsOn.ai === "claude").botId;
    await switchAgent(d, claude, "codex");
    expect((await d.api("GET", p + "/teammates")).data.teammates).toMatchObject([
      { origin: "claude", botId: claude, runsOn: { ai: "codex" } },
      { origin: null, botId: editor, runsOn: { ai: "claude" } },
    ]);
    for (const id of ["t_20261101_old1", "t_20261101_old2", "t_20261101_old3"]) {
      expect((await d.api("PATCH", p + "/tickets/" + id, { status: "ready" })).status).toBe(200);
      await until(async () => (await view(d, "red", id)).outcome, 30000, id);
      expect((await view(d, "red", id)).conversationProvider).toBe("claude");
    }
    expect(JSON.stringify(readJsonl(d.env.FAKE_ARGS_FILE))).toContain("First words");
    expect((await run("gone0one")).kind).not.toBe("fired");
    expect((await d.api("POST", p + "/tickets", { title: "Stale", teammate: "editor" })).status).toBe(404);
  } finally {
    await d.stop();
  }
}, 100000);

test("CLI and MCP pick saved IDs, board defaults and alerts reject stale or restricted choices", async () => {
  const d = await startDaemon();
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const first = (await d.api("POST", p + "/teammates/first", { ai: "claude" })).data;
    const bot = first.default;
    const m = await startMcp(d);
    try {
      expect((await m.call("list_bots", {})).text).toContain(bot);
      const created = await m.call("create_teammate", { name: "writer", scope: "global", provider: "codex" });
      expect(created.text).toContain("Created @writer");
      const list = JSON.parse((await m.call("list_bots", {})).text);
      const writer = list.bots.find((r: any) => r.handle === "writer").id;
      const refused = await m.call("manage_teammate", {
        action: "edit", scope: "global", name: writer, revision: (await d.api("GET", p + "/teammates")).data.coreRevision,
        settings: { provider: "claude" },
      });
      expect(refused.text).toContain("preview");
      // Gemini can't turn all its tools off, so it can't watch the alerts; Codex and Grok can when they are picked.
      const gemini = (await d.api("POST", p + "/teammates/create", { name: "reader", provider: "gemini", scope: "global" })).data.teammate.name;
      const no = await d.api("PUT", p + "/jobs", { jobs: { alerts: gemini } });
      expect(no.status).toBe(409);
      expect(no.data.error).toContain("Gemini can't turn all its tools off");
      const grok = (await d.api("POST", p + "/teammates/create", { name: "bird", provider: "grok", scope: "global" })).data.teammate.name;
      expect((await d.api("PUT", p + "/jobs", { jobs: { alerts: grok, small: grok } })).status).toBe(200);
      expect((await d.api("PUT", p + "/jobs", { jobs: { alerts: writer } })).status).toBe(200);
      expect((await d.api("PUT", p + "/jobs", { jobs: { alerts: bot, small: bot } })).status).toBe(200);
      expect((await d.api("POST", p + "/teammates/default", { name: writer, scope: "board" })).data.default).toBe(writer);
      const old = { coreRevision: first.coreRevision, boardOverride: null, default: bot };
      expect((await d.api("POST", p + "/teammates/default", { name: bot, scope: "core", expected: old })).status).toBe(409);
      const cli = await d.cli(["ticket", "bots", "--profile", "red"]);
      expect(cli.stdout).toContain(writer);
      const made = await d.cli(["ticket", "create", "--profile", "red", "--title", "Check", "--teammate", bot, "--json"]);
      expect(JSON.parse(made.stdout)).toMatchObject({ teammate: bot, provider: "claude" });
      expect((await m.call("create_ticket", { title: "Check two", body: "Check", teammate: writer })).isError).toBe(false);
      writeRemoteJson(d.home, true);
      const chat = await phone(d, "POST", p + "/chats", { ai: "teammate:" + bot, text: "Hello" });
      expect(chat.status).toBe(201);
      expect((await phone(d, "POST", p + "/chats", { ai: "teammate:writer", text: "Hello" })).status).toBe(400);
      expect((await d.api("POST", p + "/tickets", { title: "Invalid link", sessionId: "abc", teammate: writer })).status).toBe(400);
    } finally {
      await m.close();
    }
  } finally {
    await d.stop();
  }
}, 60000);

test("mentions and task settings use the saved identity and keep a visitor's original session", async () => {
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1" } });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const owner = (await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
    const visitor = (await d.api("POST", p + "/teammates/create", { name: "jay", provider: "codex", scope: "global" })).data.teammate.name;
    const task = (teammate: string) => d.api("PATCH", p, { taskModels: { test: { model: "", effort: "", teammate } } });
    expect((await task("jay")).status).toBe(400);
    expect((await task(visitor)).data.taskModels.test).toMatchObject({ teammate: visitor, provider: "codex" });
    const card = (await d.api("POST", p + "/tickets", { title: "Ask", status: "review", body: "Look." })).data;
    expect(card.teammate).toBe(owner);
    const path = p + "/tickets/" + card.id;
    expect((await d.api("POST", path + "/chat", { text: "@codex hello" })).status).toBe(409);
    const options = (await d.api("GET", path + "/guest-options")).data;
    expect(options.ais).toEqual([]);
    expect(options.teammates.map((x: any) => x.handle)).toEqual(["jay"]);
    const ask = async (text: string) => {
      const msg = await d.api("POST", path + "/chat", { text });
      expect(msg.data.guestTurn).toBeTruthy();
      return until(
        async () => {
          const turn = (await d.api("GET", path + "/guests")).data.turns.find((v: any) => v.id === msg.data.guestTurn);
          return turn && ["done", "failed"].includes(turn.status) ? turn : null;
        },
        30000,
        "guest",
      );
    };
    expect(await ask("@jay hello")).toMatchObject({ key: visitor, ai: "codex", status: "done" });
    const rev = (await d.api("GET", p + "/teammates")).data.coreRevision;
    const edit = { name: visitor, action: "edit", settings: { handle: "fox" }, scope: "global", revision: rev };
    await switchAgent(d, visitor, "claude", "fox");
    expect((await d.api("POST", p + "/teammates/manage", edit)).status).toBe(409);
    d.kill();
    await d.respawn();
    expect(await ask("@fox continue")).toMatchObject({ key: visitor, ai: "codex", status: "done", resumed: true });
    expect((await d.api("POST", p + "/tickets", { title: "Current", teammate: visitor })).data).toMatchObject({
      provider: "claude",
      teammate: visitor,
    });
  } finally {
    await d.stop();
  }
}, 90000);

test("Team edits cannot switch a saved Agent without the current profile preview", async () => {
  const d = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true) });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const id = (await d.api("POST", p + "/teammates/first", { ai: "claude" })).data.default;
    const home = (path = "", body = {}) => phone(d, "POST", p + "/bot-homes/" + id + path, body);
    const { revision, profile } = (await home()).data;
    const edit = (settings: object) => d.api("POST", p + "/teammates/manage", {
      action: "edit", scope: "global", name: id, revision, settings: { handle: "fox", label: "Fox", does: "Help", ...settings },
    });
    for (const change of [{ provider: "codex" }, { model: "sonnet" }, { effort: "high" }]) {
      const result = await edit(change);
      expect(result.status).toBe(409);
      expect(result.text).toContain("preview");
      expect((await home()).data).toMatchObject({ revision, profile });
    }
    const proposed = { ...profile, agent: { ...profile.agent, model: "sonnet", effort: "high" } };
    const change = { revision, profile: proposed };
    expect((await home("/save", change)).status).toBe(409);
    expect((await home()).data).toMatchObject({ revision, profile });
    expect((await edit(profile.agent)).status).toBe(200);
    expect((await home()).data).toMatchObject({
      revision: revision + 1, profile: { name: "fox", label: "Fox", does: "Help", agent: profile.agent },
    });
  } finally {
    await d.stop();
  }
}, 60000);

test("upgraded shortcuts and old chats stay with the original bot", async () => {
  const d = await startDaemon({
    before: ({ home, project }) => {
      const path = join(home, "profiles/red");
      mkdirSync(join(path, "chats"), { recursive: true });
      const now = new Date().toISOString();
      write(join(path, "profile.json"), { name: "Red", slug: "red", path: project, createdAt: now });
      const blue = join(home, "profiles/blue");
      mkdirSync(join(blue, "chats"), { recursive: true });
      mkdirSync(join(project, "blue"));
      write(join(blue, "profile.json"), { name: "Blue", slug: "blue", path: join(project, "blue"), createdAt: now });
      write(join(blue, "chats/cblue.json"), { id: "cblue", firstMessage: "private", createdAt: now, updatedAt: now });
      write(join(home, "huddle-presets.json"), ["claude", "codex"].map((name) => ({ name, aiOf: name, provider: name })));
      write(join(home, "floating-ais.json"), { off: ["claude"], order: ["codex", "claude"] });
      for (const [id, fields] of [["cold", {}], ["cgone", { teammate: "gone" }], ["cother", { ai: "codex" }]] as const) {
        write(join(path, "chats", id + ".json"), { id, firstMessage: id, createdAt: now, updatedAt: now, ...fields });
      }
    },
  });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 45000, "upgraded");
    const people = async () => (await d.api("GET", p + "/teammates")).data;
    const team = await people();
    const id = (ai: string) => team.teammates.find((r: any) => r.runsOn.ai === ai).botId;
    const a = "teammate:" + id("claude"), b = "teammate:" + id("codex");
    const stream = await events(d);
    try {
      const bot = id("claude");
      const save = await d.api("POST", p + "/teammates/manage", { action: "avatar", name: bot, animal: "fox" });
      expect(save.status).toBe(200);
      expect((await d.api("GET", "/api/avatars")).data[bot]).toEqual({ animal: "fox" });
      await until(() => stream.all.some(e => e.type === "avatars.updated"), 3000, "notify open boards of saved avatar");
    } finally {
      stream.close();
    }
    const url = "/api/floating-ais?profile=red";
    const shortcuts = async (board = "red") => (await d.api("GET", "/api/floating-ais?profile=" + board)).data.ais.map((r: any) => [r.id, r.floating]);
    const history = async (face: string, board = "red") => (await d.api("GET", "/api/profiles/" + board + "/chats?limit=10&ai=" + encodeURIComponent(face))).data.chats.map((c: any) => c.id);
    expect(await history(a)).toEqual(["cold"]);
    expect(await shortcuts()).toEqual([[b, true], [a, false]]);
    expect(await history(b)).toEqual(["cother"]);
    writeRemoteJson(d.home, true);
    const save = async (body: object) => expect((await phone(d, "PUT", url, { ...body, expected: await shortcuts() })).status).toBe(200);
    await save({ on: [] });
    expect(await shortcuts("blue")).toEqual([[b, false], [a, false]]);
    await save({ on: [], order: [a, b], off: [] });
    expect(await shortcuts()).toEqual([[a, false], [b, false]]);
    await save({ on: [a] });
    await switchAgent(d, id("claude"), "codex", "fox");
    d.kill();
    await d.respawn();
    expect(await shortcuts()).toEqual([[a, true], [b, false]]);
    expect(await history(a)).toEqual(["cold"]);
    expect(await history(b)).toEqual(["cother"]);
    expect(await history(a, "blue")).toEqual(["cblue"]);
    expect(await shortcuts("blue")).toEqual([[a, true], [b, false]]);
    expect((await phone(d, "POST", p + "/chats", { ai: "codex", text: "No raw agent" })).status).toBe(400);
    expect((await d.api("POST", p + "/teammates/manage", { action: "hide", scope: "global", name: id("claude"), revision: (await people()).coreRevision })).status).toBe(200);
    expect(await shortcuts()).toEqual([[b, false]]);
    expect((await phone(d, "POST", p + "/chats", { ai: a, text: "Hidden" })).status).toBe(400);
    expect(await history(b)).toEqual(["cother"]);
    expect(await history(a)).toEqual(["cold"]);
  } finally {
    await d.stop();
  }
}, 90000);

test("saved Team choices survive restart, preserve board exceptions and apply to new work", async () => {
  const d = await startDaemon();
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot registry");
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    const blue = "/api/profiles/blue";
    const first = (await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
    const next = (await d.api("POST", p + "/teammates/create", { name: "nova", provider: "claude", scope: "global" })).data.teammate.name;
    const patch = async (body: object) => expect((await d.api("PATCH", p, body)).status).toBe(200);
    const assign = async (scope: string, name: string) => expect((await d.api("POST", p + "/teammates/default", { scope, name })).status).toBe(200);
    const read = async (url: string) => (await d.api("GET", url + "?teamDefaults=1")).data;
    const make = async (url: string) => (await d.api("POST", url + "/tickets", { title: "Normal work" })).data;
    await assign("board", first);
    await assign("core", next);
    await patch({ smallJob: first });
    await patch({ teamDefaults: {}, smallJob: next });
    const design = { teammate: next, model: "opus", effort: "high" };
    await patch({ teamDefaults: { taskModels: { design }, model: "sonnet", codexEffort: "low" } });
    expect((await d.api("POST", p + "/teammates/manage", {
      action: "rename", scope: "global", name: next, newName: "star",
      revision: (await d.api("GET", p + "/teammates")).data.coreRevision,
    })).status).toBe(200);
    await patch({ taskModels: { design: { model: "", effort: "", copy: true } }, model: "haiku" });
    d.kill();
    await d.respawn();
    expect(await read(p)).toMatchObject({ small: next, board: { teammateJobs: { small: first }, model: "haiku", taskModels: { design: { copy: true } } } });
    expect((await read(blue)).shared).toMatchObject({ taskModels: { design: { teammate: next, provider: "claude", model: "", effort: "" } }, model: "sonnet", codexEffort: "low" });
    const old = await make(p);
    expect(old.teammate).toBe(first);
    expect(old.kind).toBeFalsy();
    expect((await make(blue)).teammate).toBe(next);
    await assign("inherit", "");
    await patch({ smallJob: "" });
    await patch({ taskModels: null, model: null });
    expect((await read(p)).board.teammateJobs?.small).toBeUndefined();
    expect((await make(p)).teammate).toBe(next);
    expect((await view(d, "red", old.id)).teammate).toBe(first);
  } finally { await d.stop(); }
}, 60000);


test("software settings do not create teammates and explicit gallery additions save one ID", async () => {
  const d = await startDaemon({
    before: ({ home, project }) => {
      const dir = join(home, "profiles/red");
      mkdirSync(dir, { recursive: true });
      write(join(dir, "profile.json"), { name: "Red", slug: "red", path: project, provider: "codex", createdAt: new Date().toISOString() });
    },
  });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "registry");
    const team = async () => (await d.api("GET", p + "/teammates")).data;
    expect(await team()).toMatchObject({ needsFirst: true, teammates: [] });
    expect((await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Grok" })).status).toBe(201);
    const result = await d.api("POST", p + "/teammates/manage", { action: "add_gallery", name: "reviewer", scope: "global" });
    expect(result.status, result.text).toBe(200);
    const id = result.data.teammate.botId;
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    expect((await team()).teammates.map((t: any) => t.handle)).toEqual(["grok", "reviewer"]);
    expect(JSON.parse(readFileSync(join(d.home, "bots-v1/active", id, "soul.json"), "utf8")).text.length).toBeGreaterThan(0);
  } finally {
    await d.stop();
  }
}, 60000);

test("historic face copies only fill an empty permanent ID, even when hidden", async () => {
  const d = await startDaemon();
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh store");
    expect((await d.api("POST", "/api/profiles", { name: "red", path: d.project })).status).toBe(201);
    const team = p + "/teammates";
    const id = (await d.api("POST", team + "/first", { ai: "claude", name: "Pip" })).data.default;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    // Reproduce a pre-upgrade ID without a saved look.
    expect((await d.api("DELETE", "/api/avatars/" + id)).status).toBe(200);
    const revision = (await d.api("GET", team)).data.coreRevision;
    expect((await d.api("POST", team + "/manage", { action: "hide", scope: "global", name: id, revision })).status).toBe(200);

    const put = (body: object, key = id) =>
      d.api("PUT", "/api/avatars/" + key + "?faces=2", body, { "x-ckanban-source": "ui" });
    const looks = [{ animal: "fox", tile: "teal" }, { animal: "owl", tile: "cream" }];
    const copy = (look: object) => put({ ...look, expectedFace: null, origin: "claude", expectedSource: null });
    const stream = await events(d);
    try {
      const results = await Promise.all(looks.map(copy));
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      const winner = results.findIndex(r => r.status === 200);
      expect(results[winner].data[id]).toEqual(looks[winner]);
      const custom = { animal: "dog", tile: "mint" };
      expect((await put(custom)).data[id]).toEqual(custom);
      const file = join(d.home, "avatars.json");
      const before = readFileSync(file, "utf8");
      expect(JSON.parse(before)[id]).toEqual(custom);
      expect((await copy(looks[0])).status).toBe(409);
      expect((await put({ ...looks[0], expectedFace: null }, "Bad_ID")).status).toBe(400);
      expect(readFileSync(file, "utf8")).toBe(before);
      const updates = () => stream.all.filter(e => e.type === "avatars.updated").length;
      await until(() => updates() >= 2, 3000, "copy and ordinary edit");
      expect(updates()).toBe(2);
    } finally {
      stream.close();
    }
  } finally {
    await d.stop();
  }
}, 60000);

test("picked mentions refuse rename, reuse and removal before sending anything", async () => {
  const d = await startDaemon({ env: { FAKE_TRANSCRIPT: "1" } });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" });
    const add = async (name: string) => {
      const r = await d.api("POST", p + "/teammates/create", { name, provider: "codex", scope: "global" });
      return { handle: name, id: r.data.teammate.name };
    };
    const jay = await add("jay"), bee = await add("bee");
    const card = (await d.api("POST", p + "/tickets", { title: "Ask", status: "review", body: "Look." })).data;
    const path = p + "/tickets/" + card.id;
    const send = (text: string, mentions = [jay]) => d.api("POST", path + "/chat", { text, mentions });
    const manage = async (action: string, more = {}) => {
      const revision = (await d.api("GET", p + "/teammates")).data.coreRevision;
      const r = await d.api("POST", p + "/teammates/manage", { action, name: jay.id, scope: "global", revision, ...more });
      expect(r.status, r.text).toBe(200);
    };
    await manage("rename", { newName: "fox" });
    expect((await send("@jay hello")).status).toBe(409);
    const replacement = await add("jay");
    expect(replacement.id).not.toBe(jay.id);
    expect((await send("@jay hello")).status).toBe(409);
    expect((await send("@bee and @jay", [bee, jay])).status).toBe(409);
    await manage("hide");
    expect((await send("@fox hello", [{ ...jay, handle: "fox" }])).status).toBe(409);
    expect((await send("no longer addressed", [bee])).status).toBe(409);
    expect((await send("/clear @bee", [bee])).status).toBe(409);
    expect((await d.api("GET", path + "/guests")).data.turns).toHaveLength(0);
    const ok = await send("@unrelated @bee and @jay", [bee, replacement]);
    expect(ok.data.guestTurn).toBeTruthy();
    expect((await d.api("GET", path + "/guests")).data.turns[0].key).toBe(bee.id);
  } finally {
    await d.stop();
  }
}, 90000);

test("guest status and competing handoffs show handles while keeping permanent keys", async () => {
  const d = await startDaemon({ env: { FAKE_STREAM_DELAY: "1000" } });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "fresh");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const pip = (await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
    const mira = (await d.api("POST", p + "/teammates/create", { name: "mira", provider: "claude", scope: "global" })).data.teammate.name;
    const ticket = async (title: string, teammate: string) => {
      const card = await d.api("POST", p + "/tickets", { title, teammate, body: "Look." });
      return p + "/tickets/" + card.data.id;
    };
    const path = await ticket("Visit", pip);
    const invite = async (text: string) => {
      const r = await d.api("POST", path + "/chat", { text, mentions: [{ handle: "mira", id: mira }] });
      expect(r.status, r.text).toBe(202);
      return r.data.guestTurns.find((t: any) => t.id === r.data.guestTurn);
    };
    const first = await invite("@mira look");
    const second = await invite("@mira again");
    const other = await ticket("Transfer", mira);
    const carry = () => d.api("POST", other + "/desk/carry", { who: pip });
    const results = await Promise.all([carry(), carry()]);
    expect(results.map(r => r.status).sort()).toEqual([202, 409]);
    expect((await d.api("GET", other)).data.teammate).toBe(pip);
    expect([first.key, second.key]).toEqual([mira, mira]);
    expect([first.statusLine, second.statusLine, results.find(r => r.status === 409)!.data.error]).toEqual([
      expect.stringMatching(/^@mira is (starting|answering)/),
      "Waits for @mira to finish its answer, then goes next.",
      expect.stringContaining("@pip"),
    ]);
  } finally {
    await d.stop();
  }
}, 60000);

test("Teammate default in a ticket's settings drops the ticket's own model and effort for the next reply", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot-default-"));
  const scripts = new Scripts(scriptDir(root));
  const d = await startDaemon({ env: { FAKE_SCRIPT_DIR: scripts.dir, CKANBAN_TICK_MS: "300" } });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    expect((await d.api("PATCH", p, { model: "haiku", effort: "medium" })).status).toBe(200);
    const plain = (await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
    const own = (await d.api("POST", p + "/teammates/create", { name: "jay", provider: "claude", model: "opus", effort: "high", scope: "global" })).data.teammate.name;
    const save = async (id: string, who: string, model: string | null, effort: string | null) => {
      const r = await d.api("POST", p + "/tickets/" + id + "/desk/settings", { who, model, effort });
      expect(r.status, r.text).toBe(200);
      return { model: r.data.model ?? null, effort: r.data.effort ?? null };
    };
    // The teammate's own settings, else none on the ticket (its runs then take the board's), as on a new ticket.
    for (const [who, model, effort] of [[own, "opus", "high"], [plain, null, null]] as const) {
      const fresh = (await d.api("POST", p + "/tickets", { title: "Fresh", teammate: who })).data;
      expect({ model: fresh.model ?? null, effort: fresh.effort ?? null }).toEqual({ model, effort });
      const { id } = (await d.api("POST", p + "/tickets", { title: "Pinned", teammate: who, model: "sonnet", effort: "low" })).data;
      expect(await save(id, who, null, "low")).toEqual({ model, effort: "low" });
      expect(await save(id, who, "sonnet", null)).toEqual({ model: "sonnet", effort });
      expect(await save(id, who, "sonnet", "low")).toEqual({ model: "sonnet", effort: "low" });
      expect(await save(id, who, null, null)).toEqual({ model, effort });
    }
    // The same chat goes on, on what was chosen.
    for (const [key, who, model, effort] of [["own", own, "opus", "high"], ["plain", plain, "haiku", "medium"]]) {
      const body = scripts.set(key, [{ summary: "one" }, { summary: "two" }, { summary: "three" }]);
      const { id } = (await d.api("POST", p + "/tickets", { title: key, body, teammate: who, model: "sonnet", effort: "low", mode: "auto" })).data;
      const ran = async (n: number) => {
        await until(async () => scripts.runs(key).length === n && !(await view(d, "red", id)).running, 30000, `run ${n}`);
        const args = scripts.runs(key)[n - 1].args;
        return [args[args.indexOf("--model") + 1], args[args.indexOf("--effort") + 1]];
      };
      const say = async (text: string) => expect((await d.api("POST", p + "/tickets/" + id + "/chat", { text })).status).toBeLessThan(300);
      await d.api("PATCH", p + "/tickets/" + id, { status: "ready" });
      expect(await ran(1)).toEqual(["sonnet", "low"]);
      const { sessionId } = await view(d, "red", id);
      await save(id, who, null, null);
      await say("Go on");
      expect(await ran(2)).toEqual([model, effort]);
      await save(id, who, "sonnet", "low");
      await say("And on");
      expect(await ran(3)).toEqual(["sonnet", "low"]);
      expect((await view(d, "red", id)).sessionId).toBe(sessionId);
    }
  } finally {
    await d.stop();
  }
}, 120000);

for (const provider of ["gemini", "codex"]) {
  test(`existing Pip ticket uses ${provider} after an Agent switch and restart`, async () => {
    const d = await startDaemon({ env: { CKANBAN_TICK_MS: "300" } });
    try {
      await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot list");
      await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
      const teammate = (await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
      const title = "Pip work RESULT-DONE";
      const { id } = (await d.api("POST", p + "/tickets", { title, teammate, mode: "auto" })).data;
      const settings = (await d.api("POST", p + "/tickets", { title: "Settings", teammate, model: "sonnet", effort: "low" })).data;
      const path = p + "/tickets/" + id;
      const meta = () => parseTicketFile(readFileSync(join(d.home, "profiles/red/tickets", id, "ticket.md"), "utf8")).meta;
      expect(meta().provider).toBe("claude");
      await switchAgent(d, teammate, provider);
      const before = await view(d, "red", id);
      d.kill();
      await d.respawn();
      const after = await view(d, "red", id);
      expect((await d.api("PATCH", path, { status: provider === "gemini" ? "planning" : "ready" })).status).toBe(200);
      await until(async () => {
        const t = await view(d, "red", id);
        return !t.running && (t.sessionStarted || t.refineStarted || t.outcome);
      }, 30000, "Pip finished");
      const log = provider === "gemini" ? d.env.FAKE_AGY_LOG : d.env.FAKE_CODEX_LOG;
      const invoked = existsSync(log) && readFileSync(log, "utf8").includes(title);
      expect([before.provider, after.provider, meta().provider, meta().conversationProvider, invoked])
        .toEqual([provider, provider, provider, provider, true]);
      const preview = await view(d, "red", settings.id);
      expect(preview).toMatchObject({ provider, model: null, effort: "low" });
      const expected = { updatedAt: preview.updatedAt, who: teammate, ai: provider, sessionRevision: null, model: null, effort: "low", ultracode: null };
      const save = await d.api("POST", p + "/tickets/" + settings.id + "/desk/settings", { who: teammate, model: null, effort: "high", expected });
      expect(save.status, save.text).toBe(200);
      expect(await view(d, "red", settings.id)).toMatchObject({ provider, effort: "high" });
      const saved = meta();
      await switchAgent(d, teammate, "claude");
      expect((await d.api("POST", path + "/chat", { text: "Never resume this on the old agent" })).status).toBe(409);
      expect(meta()).toMatchObject({ sessionId: saved.sessionId, conversationProvider: provider, teammate });
      const handoff = await d.api("POST", path + "/desk/carry", { who: teammate });
      expect(handoff.status, handoff.text).toBe(202);
      expect(meta().earlierSessions.at(-1)).toMatchObject({ sessionId: saved.sessionId, provider });
      expect(meta()).toMatchObject({ conversationProvider: "claude", teammate });
    } finally {
      await d.stop();
    }
  }, 90000);
}

test("a linked Claude session cannot follow Pip to another agent", async () => {
  const d = await startDaemon({});
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const teammate = (await d.api("POST", p + "/teammates/first", { ai: "claude", name: "Pip" })).data.default;
    const sessionId = crypto.randomUUID();
    const { id } = (await d.api("POST", p + "/tickets", { title: "Linked", teammate, sessionId })).data;
    await switchAgent(d, teammate, "codex");
    expect(await view(d, "red", id)).toMatchObject({ sessionId, provider: "claude" });
    expect((await d.api("POST", p + "/tickets/" + id + "/chat", { text: "Keep linked history" })).status).toBe(409);
  } finally {
    await d.stop();
  }
}, 60000);

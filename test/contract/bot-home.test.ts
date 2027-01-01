import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, until } from "./daemon";
import { readJsonl } from "./files";
import { phone, writeRemoteJson } from "./phone";

test("one home across Agent changes, separate projects across restart", async () => {
  const d = await startDaemon({
    env: { FAKE_ENV_KEYS: "CLAUDE_CONFIG_DIR", FAKE_TRANSCRIPT: "1", FAKE_START_MS: "450" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    const base = (board: string) => `/api/profiles/${board}/bot-homes`;
    const request = async (path: string, body = {}, status = 200, board = "red") => {
      const r = await phone(d, "POST", base(board) + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(status);
      return r.data;
    };
    expect((await d.api("POST", base("red"), {}, { "x-ckanban-run": "red/t_1" })).status).toBe(403);
    const profile = (provider: string, account: string | null = null) => ({
      name: "pip", label: "Pip", does: "Help", agent: { provider, model: null, effort: null, account },
    });
    const revision = (await request("")).revision;
    const { id } = await request("/create", { revision, profile: profile("claude") });
    const home = "/" + id;
    const change = async (provider: string) => {
      const b = { revision: (await request(home)).revision, profile: profile(provider) };
      await request(home + "/save", b, 409);
      const confirm = await request(home + "/preview", b);
      expect(confirm.to.agent.provider).toBe(provider);
      await request(home + "/save", { ...b, confirm }, 200);
    };
    const preview = await request(home + "/preview", { revision: (await request(home)).revision, profile: profile("claude", "missing") });
    expect(preview.to.agent).not.toHaveProperty("account");
    for (const [page, text] of [["soul", "Speak quietly"], ["boardSoul", "Project vermilion"]]) {
      await request(home + "/edit", { page, text, revision: 0 });
      await request(home + "/edit", { page, text, revision: 0 }, 409);
    }
    // What it remembers is the shared memory: this board's and the one for all boards.
    await request(home + "/edit", { page: "memory", text: "x", revision: 0 }, 400);
    const remember = async (text: string, scope: string) => {
      const r = await phone(d, "POST", "/api/profiles/red/memory", { text, scope });
      expect(r.status, r.text).toBe(201);
      return r.data.id;
    };
    const tea = await remember("I prefer mint tea", "all");
    await remember("The shed is in Ipoh", "board");
    const send = (text: string, board = "red") => request(home + "/message", { text }, 200, board);
    const idle = (cursor: number, board = "red") => until(async () => {
      const p = await request(home, {}, 200, board);
      if (p.chat.error) throw new Error(p.chat.error);
      return p.activity.idle && p.activity.cursor === cursor ? p.chat : null;
    }, 15000, "home reply " + cursor);
    const first = await send("The release is Tuesday");
    expect(first.botId).toBe(id);
    await change("codex");
    const a = await idle(1);
    expect(a.provider).toBe("claude");
    await send("Which day?");
    const b = await idle(2);
    expect(b.provider).toBe("codex");
    expect(b.sessionId).not.toBe(a.sessionId);
    const input = JSON.stringify(readJsonl(d.env.FAKE_CODEX_LOG).filter(x => x.method === "turn/start").at(-1));
    for (const fact of ["Tuesday", "mint tea", "Ipoh", "vermilion", "Speak quietly"]) expect(input).toContain(fact);
    d.kill();
    await d.exited();
    await d.respawn();
    await change("claude");
    await send("What drink?");
    const c = await idle(3);
    expect(readJsonl(d.env.FAKE_ARGS_FILE).filter(x => !x.side).at(-1).env.CLAUDE_CONFIG_DIR).toBe(d.env.CLAUDE_CONFIG_DIR);
    expect(c.id).toBe(a.id);
    expect(c.sessionId).not.toBe(a.sessionId);
    expect(readJsonl(d.env.FAKE_ARGS_FILE).filter(x => !x.side).at(-1).prompt).toContain("mint tea");
    expect((await d.api("GET", `/api/profiles/red/chats/${c.id}/conversation`, undefined, {"x-ckanban-run":"red/t_1"})).status).toBe(403);
    expect((await d.api("GET", "/api/profiles/red/chats?limit=10")).data.chats).toEqual([]);
    const transcript = (await phone(d, "GET", `/api/profiles/red/chats/${c.id}/conversation`)).data;
    expect(transcript.entries.filter((e: any) => e.role === "user").map((e: any) => e.text)).toEqual(["The release is Tuesday", "Which day?", "What drink?"]);
    await send("Blue question", "blue");
    const blue = await idle(1, "blue");
    expect(blue.sessionId).not.toBe(c.sessionId);
    const prompt = readJsonl(d.env.FAKE_ARGS_FILE).filter(x => !x.side).at(-1).prompt;
    expect(prompt).toContain("mint tea");
    expect(prompt).not.toMatch(/vermilion|Ipoh|Tuesday|Which day/);
    await send("Blue follow up", "blue");
    expect((await idle(2, "blue")).sessionId).toBe(blue.sessionId);
    await request(home + "/forget", { page: "soul", revision: 1, text: "" });
    expect((await phone(d, "DELETE", "/api/profiles/blue/memory/" + tea)).status).toBe(200);
    await send("Blue again", "blue");
    expect((await idle(3, "blue")).sessionId).not.toBe(blue.sessionId);
    expect(readJsonl(d.env.FAKE_ARGS_FILE).filter(x => !x.side).at(-1).prompt).not.toMatch(/mint tea|Speak quietly/);
    const history = await request(home + "/history", { page: "soul" });
    expect(history.changes[0].kind).toBe("forget");
    expect((await request(home + "/undo", { page: "soul", revision: 2, target: 2 })).text).toContain("Speak quietly");

    // Seed the exact saved states left by shutdown on both boards.
    d.kill();
    await d.exited();
    for (const board of ["red", "blue"]) {
      const dir = join(d.home, "profiles", board, "chats");
      const file = join(dir, c.id + ".json");
      const saved = JSON.parse(readFileSync(file, "utf8"));
      const held = board === "red"
        ? { interrupted: { prompt: "recover-red" }, pending: ["also-red"] }
        : { pending: ["recover-blue"] };
      writeFileSync(file, JSON.stringify({ ...saved, ...held }));
      writeFileSync(join(dir, "ordinary.json"), JSON.stringify({
        id: "ordinary", teammate: id, firstMessage: "Ask only", createdAt: saved.createdAt, updatedAt: saved.updatedAt,
        sessionId: crypto.randomUUID(), started: false, pending: [{ face: "teammate:" + id, prompt: "ordinary-" + board }],
      }));
    }
    await d.respawn();
    for (const board of ["red", "blue"]) {
      await idle(4, board);
      const path = `/api/profiles/${board}/chats`;
      await until(async () => (await d.api("GET", path + "/ordinary")).data.running === false, 15000, "Ask recovered");
      expect((await d.api("GET", path)).data.map((x: any) => x.id)).toEqual(["ordinary"]);
      expect((await d.api("GET", path + "?limit=1")).data.next).toBeNull();
      expect((await d.api("GET", path + "?q=" + (board === "red" ? "Tuesday" : "Blue"))).data.chats).toEqual([]);
    }
    d.kill();
    await d.exited();
    await d.respawn();
    for (const board of ["red", "blue"]) await idle(4, board);
    const prompts = readJsonl(d.env.FAKE_ARGS_FILE).map(x => x.prompt as string);
    for (const marker of ["recover-red", "also-red", "recover-blue", "ordinary-red", "ordinary-blue"]) {
      expect(prompts.filter(p => p?.includes(marker)), marker).toHaveLength(1);
    }
    expect(prompts.find(p => p?.includes("recover-red"))).toContain("also-red");
  } finally {
    await d.stop();
  }
}, 90000);

test("a connection change invalidates confirmation without changing the roster", async () => {
  const d = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true) });
  try {
    await until(() => existsSync(join(d.home, "bots-v1/active/index.json")), 30000, "bot list");
    await d.api("POST", "/api/profiles", { name: "Red", path: d.project });
    const base = "/api/profiles/red";
    const id = (await d.api("POST", base + "/teammates/first", { ai: "claude" })).data.default;
    const post = async (path = "", body = {}, status = 200) => {
      const r = await phone(d, "POST", base + "/bot-homes/" + id + path, body);
      expect(r.status, r.text).toBe(status);
      return r.data;
    };
    const { revision, profile } = await post();
    const change = { revision, profile: { ...profile, name: "fox", label: "Fox", does: "Help",
      agent: { provider: "codex", model: null, effort: null } } };
    const confirm = await post("/preview", change);
    expect(confirm.to.connections).toEqual([]);
    writeFileSync(join(d.home, "automation-passes.json"), JSON.stringify({ version: 1, passes: [{
      id: "sample01", name: "Sample", slug: "sample", kind: "key", status: "connected",
      url: "http://127.0.0.1:9", secret: "fixture", boards: ["red"], ais: { codex: true },
    }] }));
    await post("/save", { ...change, confirm }, 409);
    expect(await post()).toMatchObject({ revision, profile });
    const fresh = await post("/preview", change);
    expect(fresh.to.connections).toEqual(["sample01"]);
    await post("/save", { ...change, confirm: fresh });
    expect(await post()).toMatchObject({ revision: revision + 1, profile: change.profile });
  } finally {
    await d.stop();
  }
}, 60000);

test("home retry keeps one original through a started limit, restart, error and Agent switch", async () => {
  const d = await startDaemon({
    fakeMode: "limit", env: { FAKE_TRANSCRIPT: "1", FAKE_LIMIT_PARTIAL: "Partial answer before cutoff" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    const path = join(d.project, "red");
    mkdirSync(path);
    expect((await d.api("POST", "/api/profiles", { name: "red", path })).status).toBe(201);
    const base = "/api/profiles/red/bot-homes";
    const post = async (suffix: string, body = {}, status = 200) => {
      const r = await phone(d, "POST", base + suffix, body);
      expect(r.status, JSON.stringify(r.data)).toBe(status);
      return r.data;
    };
    const profile = { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: null, effort: null } };
    const { id } = await post("/create", { revision: (await post("")).revision, profile });
    const home = "/" + id;
    const message = home + "/message";
    const idle = () => until(async () => {
      const p = await post(home);
      return p.activity.idle ? p : null;
    }, 15000, "reply finished");
    const restart = async (mode: string) => {
      d.kill();
      await d.exited();
      d.env.FAKE_MODE = mode;
      await d.respawn();
    };
    const text = "  Why is the sky blue?\nExplain simply.  ";
    const usage = join(d.home, "usage-last.json");
    writeFileSync(usage, JSON.stringify({ last: { windows: [{ percent: 100, resetsAt: new Date(Date.now() + 3600000).toISOString() }] } }));
    expect((await post(message, { text })).accountBlock.code).toBe("account-out");
    expect((await idle()).chat).toBeNull();
    unlinkSync(usage);
    const { id: cid } = await post(message, { text });
    const history = async (query = "") =>
      (await phone(d, "GET", "/api/profiles/red/chats/" + cid + "/conversation" + query)).data.entries;
    const held = await idle();
    expect(held.chat.started).toBe(true);
    expect(held.chat.accountBlock.unsent).toContain("carry on after a usage limit");
    const log = join(d.home, "profiles/red/chats", cid + ".activity.jsonl");
    expect(readFileSync(log, "utf8")).toContain("Partial answer before cutoff");
    expect(JSON.stringify(await history())).not.toContain("Partial answer before cutoff");
    expect(held.activity.cursor).toBe(0);
    expect((await history()).filter((e: any) => e.role === "user").map((e: any) => e.text)).toEqual([text]);
    const saved = () => JSON.parse(readFileSync(join(d.home, "profiles/red/chats", cid + ".json"), "utf8"));
    const sourceMs = saved().homeSourceMs;
    expect(sourceMs).toBeGreaterThan(0);
    const retry = held.chat.homeRetry;
    expect(retry).toBeString();
    await restart("fail");
    expect((await idle()).chat.homeRetry).toBe(retry);
    await post(message, { retry });
    const failed = await idle();
    expect(failed.chat.error).toBeTruthy();
    expect(failed.activity.cursor).toBe(0);
    expect(await history()).toHaveLength(2);
    await restart("ok");
    profile.agent.provider = "codex";
    const b = { revision: (await post(home)).revision, profile };
    const confirm = await post(home + "/preview", b);
    await post(home + "/save", { ...b, confirm });
    expect((await history())[0].text).toBe(text);
    await post(message, { retry: failed.chat.homeRetry });
    const done = await idle();
    expect(done.activity.cursor).toBe(1);
    expect(done.chat.provider).toBe("codex");
    const input = JSON.stringify(readJsonl(d.env.FAKE_CODEX_LOG).filter(x => x.method === "turn/start").at(-1));
    expect(input.split("Why is the sky blue?")).toHaveLength(2);
    expect(input).not.toMatch(/Partial answer before cutoff|carry on after a usage limit/);
    expect(done.chat.homeRetry).toBeUndefined();
    await post(message, { retry }, 409);
    const entries = await history();
    expect(entries).toHaveLength(2);
    expect(entries[0].text).toBe(text);
    expect(JSON.stringify(entries)).not.toContain("carry on after a usage limit");
    const dir = join(d.home, "profiles/red/chats", cid + ".turns");
    expect(JSON.parse(readFileSync(join(dir, "1.json"), "utf8"))).toMatchObject({ user: text, sourceMs });
    profile.agent.provider = "claude";
    const back = { revision: (await post(home)).revision, profile };
    await post(home + "/save", { ...back, confirm: await post(home + "/preview", back) });
    await restart("slow");
    await post(message, { text: "Stop this" });
    await phone(d, "POST", "/api/profiles/red/chats/" + cid + "/stop", {});
    const stopped = await idle();
    expect(stopped.activity.cursor).toBe(1);
    expect(stopped.chat.homeRetry).toBeString();
    await restart("ok");
    await post(message, { text: "Next question" });
    expect((await idle()).activity.cursor).toBe(2);
    expect((await history("?limit=2&before=4"))[1].incomplete).toBe(true);
    expect((await history()).filter((e: any) => e.role === "user").map((e: any) => e.text)).toEqual([text, "Stop this", "Next question"]);
    expect(JSON.parse(readFileSync(join(dir, "2.json"), "utf8")).user).toBe("Next question");
  } finally {
    await d.stop();
  }
}, 90000);

test("gallery previews match automatic joins and a failed manual face still returns the new teammate", async () => {
  const d = await startDaemon({ before: ({ home }) => writeRemoteJson(home, true) });
  try {
    const path = join(d.project, "red");
    mkdirSync(path);
    expect((await d.api("POST", "/api/profiles", { name: "red", path })).status).toBe(201);
    const base = "/api/profiles/red";
    const create = async (name: string, face?: object) => {
      const { revision } = (await phone(d, "POST", base + "/bot-homes", {})).data;
      const profile = { name, label: name, does: "", agent: { provider: "claude", model: null, effort: null } };
      const r = await phone(d, "POST", base + "/bot-homes/create", { revision, profile, face });
      expect(r.status, r.text).toBe(200);
      return r.data;
    };
    await create("developer");
    await create("orchard");
    const { faces } = (await d.api("GET", base + "/teammate-gallery")).data;
    expect(faces.monkey.tile).not.toBe("mint");
    expect(faces.unknown.animal).not.toBe("frog");
    const second = await create("developer-2");
    const other = await create("river");
    const file = join(d.home, "avatars.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved[second.id]).toEqual(faces.monkey);
    expect(saved[other.id]).toEqual(faces.unknown);
    writeFileSync(file, "{");
    const manual = await create("sales", { animal: "elephant", tile: "coral" });
    expect(manual.id).toBeTruthy();
    expect(manual.faceError).toContain("face could not be saved");
    expect((await create("support")).faceError).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("{");
  } finally { await d.stop(); }
}, 30000);

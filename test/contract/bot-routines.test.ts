import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAKE_CLAUDE, startDaemon, until } from "./daemon";
import { startMcp } from "./mcp";
import { phone, writeRemoteJson } from "./phone";

// Only the tool-free side call gets the structured reply. All other calls
// go to the ordinary fixture, including the actual home conversation.
const claude = `#!/bin/sh
case " $* " in
  *" --help "*) echo "--tools --strict-mcp-config --disable-slash-commands --no-session-persistence --setting-sources --settings --effort ";;
  *" --disable-slash-commands "*) exec "${process.execPath}" -e '
    const input = JSON.parse(await Bun.stdin.text());
    const x = input.sources[0];
    const row = "notes" in input ? {source:x.id,fact:x.text}
       : {source:x.id,action:"Review change",reason:"Updated project"};
    await Bun.sleep(350);
    console.log(JSON.stringify({result:JSON.stringify([row]),total_cost_usd:0.25}));';;
  *) exec "${process.execPath}" "${FAKE_CLAUDE}" "$@";;
esac
`;

function project(path: string, name: string) {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", path, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } })
      .toString()
      .trim();
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/example/" + name + ".git");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "Fix filter layout");
  return git("rev-parse", "HEAD");
}

test("one pair, board-local drafts, guarded writes, no tickets", async () => {
  const d = await startDaemon({
    stubs: { claude },
    env: { FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "600000" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      project(path, name);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    const post = async (path: string, body = {}, status = 200, board = "red") => {
      const r = await phone(d, "POST", `/api/profiles/${board}/bot-homes` + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(status);
      return r.data;
    };
    const profile = { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } };
    const { id } = await post("/create", { revision: (await post("")).revision, profile, routines: { look: { enabled: false } } });
    const path = "/" + id + "/routines";
    const get = (board = "red") => post(path, {}, 200, board);
    const run = (job: string, status = 200) => post(path, { action: "run", job }, status);
    const set = async (enabled: boolean) => post(path, { action: "set", job: "look", settings: { enabled, cadence: "2h" }, revision: (await get()).revision });
    const done = (job: string) => until(async () => {
      const v = await get();
      return !v[job].running && v[job].last ? v : null;
    });
    expect((await get()).memory.enabled).toBe(true);
    expect((await get("blue")).look.enabled).toBe(false);
    const cli = await d.cli(["ticket", "routines", id, "--profile", "red"]);
    expect(cli.stdout, cli.stderr).toContain("cadence");
    const m = await startMcp(d);
    try {
      const reply = await m.call("bot_routines", { profile: "red", id });
      expect(reply.text).toContain("cadence");
    } finally {
      await m.close();
    }
    await run("memory", 400);
    expect((await d.api("POST", "/api/profiles/red/bot-homes" + path, {}, { "x-ckanban-run": "red/t_1" })).status).toBe(403);
    for (const board of ["red", "blue"]) {
      await post("/" + id + "/message", { text: "Release in " + board }, 200, board);
      await until(async () => (await post("/" + id, {}, 200, board)).activity.cursor === 1);
    }
    expect((await post(path, { action: "check" })).modes).toEqual({ look: null, memory: null, outside: null });
    await run("look", 400);
    await set(true);
    await run("look");
    await run("look", 400);
    await set(false);
    const cancelled = await done("look");
    expect(cancelled.look.last.error).toContain("changed");
    expect(cancelled.suggestions).toEqual([]);
    await set(true);
    await run("look");
    const edit = { revision: (await post("/" + id)).revision, profile: { ...profile, agent: { provider: "codex", model: null, effort: null } } };
    await post("/" + id + "/save", { ...edit, confirm: await post("/" + id + "/preview", edit) });
    const stale = await done("look");
    expect(stale.look.last.error).toContain("changed");
    expect(stale.suggestions).toEqual([]);
    const back = { revision: (await post("/" + id)).revision, profile };
    await post("/" + id + "/save", { ...back, confirm: await post("/" + id + "/preview", back) });
    await run("look");
    const v = await done("look");
    expect(v.look.last.error, JSON.stringify(v)).toBeUndefined();
    expect(v.look.last.usage.cost_usd).toBe(0.25);
    expect(v.suggestions[0].reference.label).toContain("Fix filter layout");
    expect(v.suggestions[0].reference.url).toContain("/example/red/commit/");
    expect((await get("blue")).suggestions[0].reference.url).toContain("/example/blue/commit/");
    const blueReference = (await get("blue")).suggestions[0].reference;
    const key = v.suggestions[0].key;
    expect((await post(path, { action: "draft", key })).teammate).toBe(id);
    await post(path, { action: "draft", key }, 409, "blue");
    await post(path, { action: "dismiss", key });
    d.kill();
    await d.exited();
    await d.respawn();
    expect((await get()).suggestions).toEqual([]);
    expect((await get("blue")).suggestions[0].reference).toEqual(blueReference);
    writeFileSync(join(d.project, "red", "change"), "");
    await run("look");
    const dismissed=await done("look");
    expect(dismissed.suggestions).toEqual([]);
    expect(dismissed.look.last.sources).toEqual([]);
    await run("memory");
    const mem = await done("memory");
    expect(mem.memory.last.error, JSON.stringify(mem)).toBeUndefined();
    expect(mem.memory.last.target).toBe(1);
    const page = "boardMemory";
    const snapshot = async (board: string) => (await post("/" + id, {}, 200, board)).snapshot.boardMemory;
    const red = await snapshot("red");
    expect(red.text).toContain("Release in red");
    expect((await snapshot("blue")).text).toBe("\n- Release in blue");
    await run("memory");
    expect((await done("memory")).memory.last.sources).toEqual([]);
    await post("/" + id + "/edit", { page, revision: 1, text: red.text + "\nManual" });
    expect((await post("/" + id + "/undo", { page, revision: 2, target: 1 })).text).toContain("Manual");
    expect((await snapshot("red")).text).not.toContain("Release");
    for (const board of ["red", "blue"]) {
      const r = await d.api("GET", "/api/profiles/" + board + "/tickets?scope=list");
      expect(r.data.tickets).toEqual([]);
    }
  } finally {
    await d.stop();
  }
}, 90000);

test("timer coalesces missed slots, recovers interrupted progress and never repeats on restart", async () => {
  const d = await startDaemon({
    stubs: { claude },
    env: { FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "150" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    await d.api("POST", "/api/profiles", { name: "red", path: d.project });
    const base = "/api/profiles/red/bot-homes";
    const post = async (path: string, body = {}) => {
      const r = await phone(d, "POST", base + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      return r.data;
    };
    const profile = { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } };
    const { id } = await post("/create", { revision: (await post("")).revision, profile });
    await post("/" + id + "/message", { text: "This is a new fact" });
    await until(async () => (await post("/" + id)).activity.cursor === 1);
    const path = "/" + id + "/routines";
    d.kill();
    await d.exited();
    const file = join(d.home, "bots-v1", "active", id, "routines.json");
    const state = await Bun.file(file).json();
    state.look.slot = state.memory.slot = "2020-03-01 03:00:00";
    state.running = { board: "red", job: "memory" };
    writeFileSync(file, JSON.stringify(state));
    await d.respawn();
    const v = await until(async () => {
      const view = await post(path);
      return view.memory.history?.length === 2 && !view.memory.running ? view : null;
    });
    expect(v.memory.history[1].error).toContain("Interrupted");
    expect(v.memory.last.manual).toBe(false);
    expect(v.look.history.length).toBe(1);
    expect(v.memory.last.target, JSON.stringify(v.memory)).toBe(1);
    d.kill();
    await d.exited();
    await d.respawn();
    const after = await post(path);
    expect(after.memory.history).toEqual(v.memory.history);
    expect(after.look.history).toEqual(v.look.history);
  } finally {
    await d.stop();
  }
}, 60000);

test("Look reads only open GitHub reviews on the allowed board, rechecks and forgets revoked work", async () => {
  const signals = mkdtempSync(join(tmpdir(), "look-review-"));
  const calls: any[] = [];
  const updated = new Date(Date.now() - 60000).toISOString();
  let changeAfterRead = false;
  let title = "Update filters",
    fail = false,
    removed = false;
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response("");
      const m = (await req.json()) as any;
      if (!m.id) return new Response("", { status: 202 });
      if (m.method === "tools/call") calls.push(m.params);
      if (fail) return new Response("private failure", { status: 500 });
      const result =
        m.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
          : m.method === "tools/list"
          ? { tools: [{ name: "search_pull_requests", annotations: { readOnlyHint: true } }] }
          : {
              structuredContent: {
                items: removed
                  ? []
                  : [7, 8].map((number) => ({
                      number,
                      title,
                      state: "open",
                      html_url: "https://github.com/example/red/pull/" + number,
                      body: "private body",
                      updated_at: number === 7 ? updated : "2020-01-01T00:00:00Z",
                    })),
              },
            };
      if (changeAfterRead && m.method === "tools/call") {
        title = "Edited during the run";
        changeAfterRead = false;
      }
      return Response.json({ jsonrpc: "2.0", id: m.id, result });
    },
  });
  const pass = {
    id: "github01",
    name: "GitHub",
    slug: "github",
    kind: "key",
    status: "connected",
    url: service.url.href,
    secret: "private_key_sample_123456",
    boards: ["red"],
    ais: { claude: true },
    automations: true,
  };
  const save = (home: string) =>
    writeFileSync(
      join(home, "automation-passes.json"),
      JSON.stringify({ version: 1, passes: [pass, { ...pass, id: "unsupported", slug: "other", name: "Other" }] }),
    );
  const d = await startDaemon({
    stubs: { claude: claude.replace("input.sources[0]", 'input.sources.find(x=>x.id.startsWith("connection/")) || input.sources[0]')
      .replace("await Bun.sleep", `if(x.text.includes("Distinctive review")) await Bun.write("${signals}/started","1"); await Bun.sleep`)
      .replace("[row]", 'x.text.includes("Distinctive review") ? [{...row,source:input.sources[0].id,reason:x.text}] : [row]') },
    env: { FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "600000" },
    before: ({ home }) => {
      writeRemoteJson(home, true);
      save(home);
    },
  });
  try {
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      project(path, name);
      await d.api("POST", "/api/profiles", { name, path });
    }
    const post = async (path: string, body = {}, board = "red", status = 200) => {
      const r = await phone(d, "POST", "/api/profiles/" + board + "/bot-homes" + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(status);
      return r.data;
    };
    const { id } = await post("/create", {
      revision: (await post("")).revision,
      profile: { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } },
    });
    for (const b of ["red", "blue"]) {
      await post("/" + id + "/message", { text: "Test" }, b);
      await until(async () => (await post("/" + id, {}, b)).activity.cursor === 1);
    }
    const path = "/" + id + "/routines";
    const run = async () => {
      await post(path, { action: "run", job: "look" });
      return until(async () => {
        const v = await post(path);
        return v.look.running ? null : v;
      });
    };
    const first = await run();
    expect(calls.length).toBeGreaterThan(0);
    const item = first.suggestions[0];
    expect(item.reference.url).toBe("https://github.com/example/red/pull/7");
    expect(first.look.last.sources.length).toBe(2);
    expect(first.sources.details.find((x: any) => x.id === "unsupported").error).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain("private");
    const draft = await post(path, { action: "draft", key: item.key });
    expect(draft).toEqual({
      profile: "red",
      teammate: id,
      title: item.action,
      body: item.reason,
      source: item.source,
      reference: item.reference,
    });
    draft.title = "Edited by owner";
    expect((await post(path)).suggestions[0].action).toBe(item.action);
    expect((await d.api("GET", "/api/profiles/red/tickets?scope=list")).data.tickets).toEqual([]);
    expect((await run()).look.last.sources).toEqual([]);
    fail = true;
    expect((await run()).suggestions).toEqual([]);
    fail = false;
    const recovered = await run();
    expect(recovered.look.last.sources).toEqual([]);
    expect(recovered.suggestions[0]?.reference).toEqual(item.reference);
    title = "Changed title";
    changeAfterRead = true;
    expect((await run()).suggestions).toEqual([]);
    const edited = await run();
    expect(edited.suggestions[0].reference.label).toContain(title);
    removed = true;
    expect((await run()).suggestions).toEqual([]);
    fail = true;
    expect((await run()).sources.details.find((x: any) => x.id === pass.id).error).toBeTruthy();
    fail = false;
    removed = false;
    title = "New request";
    const next = (await run()).suggestions[0];
    pass.boards = [];
    save(d.home);
    expect((await post(path)).suggestions).toEqual([]);
    expect(JSON.stringify((await post(path)).look.history)).not.toContain("example/red/7");
    await post(path, { action: "draft", key: next.key }, "red", 409);
    const count = calls.length;
    await run();
    expect(calls.length).toBe(count);
    pass.boards = ["red"];
    pass.automations = false;
    save(d.home);
    expect((await run()).sources.connections).toEqual([]);
    expect(calls.length).toBe(count);
    pass.automations = true;
    pass.ais.claude = false;
    save(d.home);
    expect((await run()).sources.connections).toEqual([]);
    expect(calls.length).toBe(count);
    // This independent card never shared an input with review text.
    await d.api("POST", "/api/profiles/red/tickets", { title: "Independent", status: "backlog" });
    const local = (await run()).suggestions[0];
    expect(local.reference.ticket).toBeTruthy();
    pass.ais.claude = true;
    save(d.home);
    title = "Distinctive review";
    await d.api("POST", "/api/profiles/red/tickets", { title: "Mixed", status: "backlog" });
    const pending = run();
    await until(() => Bun.file(join(signals, "started")).exists());
    pass.boards = [];
    save(d.home);
    const interrupted = await pending;
    expect(interrupted.look.last.error).toContain("changed");
    expect(interrupted.suggestions).toEqual([local]);
    pass.boards = ["red"];
    save(d.home);
    const mixed = (await run()).suggestions.find((a: any) => a.reason.includes(title));
    expect(mixed.reference.ticket).toBeTruthy();
    pass.boards = [];
    save(d.home);
    d.kill();
    await d.exited();
    await d.respawn();
    const reopened = await post(path);
    expect((await post(path, { action: "draft", key: local.key })).body).toBe(local.reason);
    expect(reopened.suggestions).toEqual([local]);
    await post(path, { action: "draft", key: mixed.key }, "red", 409);
    for (const call of calls) {
      expect(call.name).toBe("search_pull_requests");
      expect(call.arguments.query).toContain("repo:example/red is:open review-requested:@me");
    }
  } finally {
    await d.stop();
    service.stop(true);
    rmSync(signals, { recursive: true, force: true });
  }
}, 90000);

test("Memory waits only for its own bot across boards and discards stale drafts", async () => {
  const gate = mkdtempSync(join(tmpdir(), "upkeep-"));
  const held = join(gate, "hold");
  const collected = join(gate, "collected");
  const controlled = claude.replace("await Bun.sleep(350);", `
    if (await Bun.file(${JSON.stringify(held)}).exists()) {
      await Bun.write(${JSON.stringify(collected)}, "ready");
      while (await Bun.file(${JSON.stringify(held)}).exists()) await Bun.sleep(20);
    }`);
  const d = await startDaemon({
    stubs: { claude: controlled },
    env: { FAKE_TRANSCRIPT: "1", FAKE_STREAM_DELAY: "800", CKANBAN_TICK_MS: "150" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    for (const name of ["red", "blue"]) {
      const path = join(d.project, name);
      mkdirSync(path);
      expect((await d.api("POST", "/api/profiles", { name, path })).status).toBe(201);
    }
    const post = async (path: string, body = {}, board = "red", status = 200) => {
      const r = await phone(d, "POST", "/api/profiles/" + board + "/bot-homes" + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(status);
      return r.data;
    };
    const create = async (name: string) => "/" + (await post("/create", {
      revision: (await post("")).revision,
      routines: { look: { enabled: false }, memory: { cadence: "weekly" } },
      profile: { name, label: name, does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } },
    })).id;
    const pip = await create("pip");
    const sam = await create("sam");
    const path = pip + "/routines";
    const run = (status = 200) => post(path, { action: "run", job: "memory" }, "red", status);
    const done = () => until(async () => {
      const v = (await post(path)).memory;
      return !v.running && v.last;
    });
    await post(pip + "/message", { text: "First fact" });
    await until(async () => (await post(pip)).activity.idle);
    await post(sam + "/message", { text: "Unrelated" }, "blue");
    expect((await post(sam, {}, "blue")).activity.idle).toBe(false);
    expect((await run()).memory.running).toBe(true);
    expect((await done()).target).toBe(1);
    expect((await post(sam, {}, "blue")).activity.idle).toBe(false);
    await post(pip + "/message", { text: "Second fact" });
    await until(async () => (await post(pip)).activity.idle);
    d.kill();
    await d.exited();
    const file = join(d.home, "bots-v1", "active", pip.slice(1), "routines.json");
    const state = await Bun.file(file).json();
    const missed = "2020-03-02 03:00:00";
    state.memory.slot = missed;
    writeFileSync(file, JSON.stringify(state));
    writeFileSync(held, "hold");
    await d.respawn();
    await until(() => Bun.file(collected).exists());
    expect((await run(400)).error).toContain("already running");
    await post(pip + "/message", { text: "Blue fact" }, "blue");
    rmSync(held);
    expect((await done()).error).toContain("changed");
    expect((await run(400)).error).toContain("idle");
    expect((await post(pip)).snapshot.boardMemory.revision).toBe(1);
    expect((await post(path)).memory.slot).toBe(missed);
    const retried = await until(async () => {
      const v = (await post(path)).memory;
      return !v.running && v.last.target === 2 && v;
    });
    expect(retried.last.manual).toBe(false);
    expect(retried.history.length).toBe(3);
    expect((await post(pip, {}, "blue")).snapshot.boardMemory.text).toBe("\n- Blue fact");
    expect((await post(pip)).snapshot.boardMemory.text).toBe("\n- First fact\n- Second fact");
    await run();
    expect((await done()).sources).toEqual([]);
  } finally {
    rmSync(gate, { recursive: true, force: true });
    await d.stop();
  }
}, 60000);

test("Look defers a full board and retries overflow across restart", async () => {
  const signals = mkdtempSync(join(tmpdir(), "look-save-"));
  const d = await startDaemon({
    stubs: { claude: claude
      .replace("await Bun.sleep", `
        const counter = "${signals}/" + x.board;
        const n = await Bun.file(counter).exists() ? Number(await Bun.file(counter).text()) + 1 : 1;
        await Bun.write(counter, String(n));
        await Bun.sleep`)
      .replace("total_cost_usd:0.25", "total_cost_usd:n/4")
      .replace("[row]", 'input.sources.filter(x=>!x.text.includes("Ignore")).slice(0,5).map(x=>({...row,source:x.id,action:x.text}))') },
    env: { FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "600000" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    for (const board of ["red", "blue"]) {
      const path = join(d.project, board);
      mkdirSync(path);
      await d.api("POST", "/api/profiles", { name: board, path });
    }
    const post = async (board: string, path: string, body = {}) => {
      const r = await phone(d, "POST", "/api/profiles/" + board + "/bot-homes" + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      return r.data;
    };
    const profile = { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } };
    const { id } = await post("red", "/create", { revision: (await post("red", "")).revision, profile });
    for (const board of ["red", "blue"]) {
      for (let i = 0; i < (board === "red" ? 5 : 2); i++)
        await d.api("POST", "/api/profiles/" + board + "/tickets", { title: board + i, status: "backlog" });
      expect((await d.api("GET", "/api/profiles/" + board + "/tickets?scope=list")).data.tickets.length).toBe(board === "red" ? 5 : 2);
      await post(board, "/" + id + "/message", { text: "Test" });
      await until(async () => (await post(board, "/" + id)).activity.cursor === 1);
    }
    const path = "/" + id + "/routines";
    const file = join(d.home, "bots-v1", "active", id, "routines.json");
    const calls = async (board: string) => {
      const counter = Bun.file(join(signals, board));
      return await counter.exists() ? Number(await counter.text()) : 0;
    };
    const run = async () => {
      await post("red", path, { action: "run", job: "look" });
      await until(async () => !(await post("red", path)).look.running);
      const state = await Bun.file(file).json();
      return [await calls("red"), await calls("blue"), ...["red", "blue"].map(b => state.ideas.filter((a: any) => a.board === b).length)];
    };
    const dismiss = async () => {
      const key = (await post("red", path)).suggestions[0].key;
      await post("red", path, { action: "dismiss", key });
      d.kill();
      await d.exited();
      await d.respawn();
    };
    const full = await run();
    await dismiss();
    const partial = await run();
    await dismiss();
    expect([full, partial, await run()]).toEqual([[1,0,5,0],[1,1,4,1],[1,2,3,2]]);
    expect(new Set((await post("blue", path)).suggestions.map((a: any) => a.source)).size).toBe(2);
    await dismiss();
    await d.api("POST", "/api/profiles/blue/tickets", { title: "Ignore", status: "backlog" });
    expect(await run()).toEqual([1,3,2,2]);
    expect(await run()).toEqual([1,3,2,2]);
    if (process.getuid?.() !== 0) {
      const dir = join(d.home, "bots-v1", "active", id);
      const failedSave = async (call: number, blockUsage: boolean) => {
        await post("blue", path, { action: "run", job: "look" });
        await until(async () => (await calls("blue")) === call);
        chmodSync(dir, 0o555);
        try {
          if (blockUsage) chmodSync(join(dir, "seen"), 0o555);
          await until(async () => (await phone(d, "POST", "/api/profiles/blue/bot-homes" + path, {})).status !== 200);
        } finally {
          chmodSync(dir, 0o755);
          if (blockUsage) chmodSync(join(dir, "seen"), 0o755);
        }
        d.kill();
        await d.exited();
        await d.respawn();
        const view = await post("blue", path);
        expect(await calls("blue")).toBe(call);
        expect(view.suggestions).toHaveLength(2);
        return view.look;
      };
      const costs = (look: any) => look.history.filter((r: any) => r.usage).map((r: any) => r.usage.cost_usd);
      await d.api("POST", "/api/profiles/blue/tickets", { title: "Failed save", status: "backlog" });
      const recovered = await failedSave(4, false);
      expect(costs(recovered)).toEqual([1, 0.75, 0.5, 0.25]);
      expect(recovered.last.error).toContain("Interrupted");
      expect(recovered.last.count).toBe(0);
      expect(await run()).toEqual([1,5,2,3]);
      const retry = await post("blue", path);
      expect(costs(retry.look)).toEqual([1.25, 1, 0.75, 0.5, 0.25]);
      expect(retry.suggestions.filter((a: any) => a.action.includes("Failed save"))).toHaveLength(1);
      await post("blue", path, { action: "dismiss", key: retry.suggestions[0].key });
      await d.api("POST", "/api/profiles/blue/tickets", { title: "Storage unavailable", status: "backlog" });
      const unknown = await failedSave(6, true);
      expect(unknown.last.error).toMatch(/usage is unknown.*may have run/i);
      expect(unknown.last.error).not.toContain("Memory");
      expect(unknown.last.usage).toBeUndefined();
      expect(costs(unknown)).toEqual(costs(retry.look));
      expect(await run()).toEqual([1,7,2,3]);
      expect(costs((await post("blue", path)).look)).toEqual([1.75, 1.25, 1, 0.75, 0.5, 0.25]);
    }
    // A full list still gets pruned before deciding whether to generate.
    d.kill();
    await d.exited();
    const state = await Bun.file(file).json();
    const expired = state.ideas.find((a: any) => a.board === "red");
    expired.reference.expiresAt = 0;
    writeFileSync(file, JSON.stringify(state));
    await d.respawn();
    await d.api("POST", "/api/profiles/red/tickets", { title: "Replacement", status: "backlog" });
    expect((await run())[0]).toBe(2);
    const red = (await post("red", path)).suggestions;
    expect(red.some((a: any) => a.key === expired.key)).toBe(false);
    expect(red.some((a: any) => a.action.includes("Replacement"))).toBe(true);
  } finally {
    rmSync(signals, { recursive: true, force: true });
    await d.stop();
  }
}, 90000);

test("Memory batches whole home turns across restarts and provider changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "memory-boundary-"));
  const log = join(dir, "calls");
  const stub = claude.replace("await Bun.sleep(350);", `
    const file = Bun.file("${log}");
    const calls = await file.exists() ? await file.json() : [];
    calls.push(input.sources.map(s => s.text));
    await Bun.write(file, JSON.stringify(calls));
    row.fact = calls.length === 6 ? "invalid draft" : x.text.slice(0, 10);
  `);
  const d = await startDaemon({
    stubs: { claude: stub },
    env: { FAKE_TRANSCRIPT: "1", CKANBAN_TICK_MS: "600000" },
    before: ({ home }) => writeRemoteJson(home, true),
  });
  try {
    await d.api("POST", "/api/profiles", { name: "red", path: d.project });
    const post = async (path: string, body = {}) => {
      const r = await phone(d, "POST", "/api/profiles/red/bot-homes" + path, body);
      expect(r.status, JSON.stringify(r.data)).toBe(200);
      return r.data;
    };
    const profile = { name: "pip", label: "Pip", does: "Help", agent: { provider: "claude", model: "sonnet", effort: null } };
    const { id } = await post("/create", { revision: (await post("")).revision, profile });
    const bot = "/" + id;
    const change = async (local: boolean) => {
      const edit = { revision: (await post(bot)).revision, profile: local
        ? { ...profile, agent: { provider: "codex", model: null, effort: null } } : profile };
      await post(bot + "/save", { ...edit, confirm: await post(bot + "/preview", edit) });
    };
    await post(bot + "/message", { text: "seed" });
    await until(async () => (await post(bot)).activity.cursor === 1);
    d.kill();
    await d.exited();
    const base = join(d.home, "profiles/red/chats", "home" + id);
    const chat = await Bun.file(base + ".json").json();
    const turn = await Bun.file(base + ".turns/1.json").json();
    const prefix = "abcdefghij";
    const turns = [
      "界".repeat(39990), prefix + "\n[private] secret",
      "b".repeat(39990), prefix + "\n[role] temporary",
      "c".repeat(39990), prefix + "\n> quoted",
      "d".repeat(39990), prefix + "🌕",
      "e".repeat(39990), "🌕".repeat(10),
      "z".repeat(40001), "After skip",
    ];
    turns.forEach((user, i) => writeFileSync(base + ".turns/" + (i + 1) + ".json", JSON.stringify({ ...turn, user })));
    writeFileSync(base + ".json", JSON.stringify({ ...chat, homeTurns: turns.length, homeRows: turns.length }));
    await d.respawn();
    const state = join(d.home, "bots-v1", "active", id, "routines.json");
    const cursor = async () => (await Bun.file(state).json()).boards.red.memory.cursor;
    let calls = 0;
    const run = async (end: number, ...sent: number[]) => {
      const path = bot + "/routines";
      await post(path, { action: "run", job: "memory" });
      const last = await until(async () => {
        const v = await post(path);
        return v.memory.running ? null : v.memory.last;
      });
      expect(await cursor(), JSON.stringify(last)).toBe(end);
      const actual = await Bun.file(log).json();
      if (sent.length) {
        calls++;
        expect(actual.at(-1)).toEqual(sent.map(n => turns[n - 1]));
      }
      expect(actual.length).toBe(calls);
      return last;
    };
    await run(1, 1);
    d.kill();
    await d.exited();
    await d.respawn();
    expect(await cursor()).toBe(1);
    await run(2);
    await run(3, 3);
    await run(4);
    await run(5, 5);
    await change(true);
    expect((await run(5)).error).toContain("cannot process outside text");
    await change(false);
    await run(6, 6);
    await run(7, 7);
    expect((await run(7, 8)).error).toContain("InvalidAnswer");
    d.kill();
    await d.exited();
    await d.respawn();
    expect(await cursor()).toBe(7);
    await run(8, 8);
    await run(10, 9, 10);
    const last = await run(12, 12);
    expect(last.error).toContain("40,000 characters (11)");
    expect(last.count).toBe(1);
    expect((await Bun.file(base + ".turns/11.json").json()).user).toBe(turns[10]);
    await run(12);
  } finally {
    await d.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);

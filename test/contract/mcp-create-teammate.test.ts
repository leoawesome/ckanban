import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { startDaemon, until } from "./daemon";
import { phone, writeRemoteJson } from "./phone";
import { readJsonl } from "./files";
import { startMcp, type Mcp } from "./mcp";

test("standalone MCP and both user chats create teammates without replacing anyone", async () => {
  const d = await startDaemon({ env: { FAKE_MODE: "slow", FAKE_ENV_PREFIXES: "CKANBAN_TEAM_TOKEN,CKANBAN_QUICK_CHAT,CKANBAN_TICKET" } });
  const clients: Mcp[] = [];
  const connect = async (env = {}) => {
    const m = await startMcp(d, { env });
    clients.push(m);
    return m;
  };
  try {
    const p = "/api/profiles/team";
    expect((await d.api("POST", "/api/profiles", { name: "Team", path: d.project })).status).toBe(201);
    const outside = await connect();
    const tool = "create_teammate";
    const role = { name: "Sum Check", prompt: "Check sums.", provider: "codex", model: "gpt-fake-1", effort: "high", lead: true, mode: "monitor", canEdit: true, workspace: "own" };
    expect((await outside.request("tools/list")).result.tools.map((t: any) => t.name)).toContain(tool);
    expect((await outside.call(tool, role)).text).toContain("Created @sum-check");
    expect((await outside.call(tool, role)).text).toContain("Reused @sum-check");
    expect((await outside.call("save_huddle_preset", { name: "everywhere", prompt: "Global job.", scope: "global" })).isError).toBe(false);
    writeRemoteJson(d.home, true);
    const ticket = (await d.api("POST", p + "/tickets", { title: "Test", status: "backlog" })).data.id;
    await d.api("POST", p + "/tickets/" + ticket + "/chat", { text: "Create a teammate." });
    await phone(d, "POST", p + "/chats", { text: "Create a teammate.", ai: "claude" });
    const envFor = (key: string) => until(() => existsSync(d.env.FAKE_ARGS_FILE)
      ? readJsonl(d.env.FAKE_ARGS_FILE).find((c: any) => c.env?.[key] && c.env.CKANBAN_TEAM_TOKEN)?.env : null, 15000, key);
    const quickEnv = await envFor("CKANBAN_QUICK_CHAT");
    const ticketEnv = await envFor("CKANBAN_TICKET");
    const quick = await connect(quickEnv);
    const chat = await connect(ticketEnv);
    for (const m of [quick, chat]) {
      expect((await m.request("tools/list")).result.tools.map((t: any) => t.name)).toContain(tool);
      expect((await m.call(tool, { ...role, profile: "other" })).isError).toBe(true);
      expect((await m.call(tool, { ...role, scope: "global" })).isError).toBe(true);
      expect((await m.call("save_huddle_preset", { ...role, prompt: "Overwritten" })).text).toContain("Nothing was saved");
      const deletion = await m.call("delete_huddle_preset", { name: "sum-check" });
      if (m === quick) expect(deletion.text).toContain("Nothing was deleted");
      else expect(deletion.isError).toBe(true);
    }
    const make = (m: Mcp, name: string, prompt = "Review sums.") => m.call(tool, { name, prompt });
    const both = await Promise.all([make(quick, "alpha"), make(chat, "beta")]);
    expect(both.map(r => r.isError)).toEqual([false, false]);
    for (const [client, name] of [[quick, "alpha"], [chat, "beta"]] as const) {
      const edit = await client.call("manage_teammate", { action: "edit", name, settings: { does: "Check totals" } });
      expect(edit.text).toContain("Check totals");
    }
    const race = await Promise.all([make(quick, "Same Name", "First"), make(chat, "same-name", "Second")]);
    expect(race.filter(r => !r.isError)).toHaveLength(1);
    for (const name of ["sum-check", "everywhere", "main", "codex", "reviewer"]) {
      expect((await make(chat, name)).isError).toBe(true);
    }
    expect((await chat.call(tool, { ...role, name: "invalid", model: "opus" })).isError).toBe(true);
    for (const env of [{ CKANBAN_TICKET: ticketEnv.CKANBAN_TICKET }, { ...ticketEnv, CKANBAN_HUDDLE_AGENT: "h/a" },
      { ...quickEnv, CKANBAN_TEAM_TOKEN: ticketEnv.CKANBAN_TEAM_TOKEN }, { CKANBAN_ASK: "team/t/pass" }]) {
      const denied = await connect(env);
      expect((await make(denied, "forbidden")).isError).toBe(true);
      expect((await denied.call("manage_teammate", { action: "delete", name: "alpha" })).isError).toBe(true);
    }
    const rows = (await d.api("GET", p + "/huddle-presets")).data;
    const find = (name: string) => rows.find((t: any) => t.name === name);
    expect(find("sum-check")).toMatchObject({ ...role, name: "sum-check", source: "board" });
    expect(find("everywhere")).toMatchObject({ prompt: "Global job.", source: "global" });
    for (const name of ["alpha", "beta", "same-name"]) expect(rows.filter((t: any) => t.name === name)).toHaveLength(1);
    expect(find("invalid")).toBeUndefined();
    expect(find("forbidden")).toBeUndefined();
  } finally {
    await Promise.all(clients.map(m => m.close()));
    await d.stop();
  }
}, 60000);

test("long handles stay stable and management changes only existing teammates", async () => {
  const d = await startDaemon();
  const m = await startMcp(d);
  try {
    await d.api("POST", "/api/profiles", { name: "Team", path: d.project });
    const role = { name: "accessibility and color checker", prompt: "Review colors." };
    const name = "accessibility-and-color";
    const create = () => m.call("create_teammate", role);
    const outcomes = await Promise.all([create(), create()]);
    expect(outcomes.map(r => r.text.split(" ")[0]).sort()).toEqual(["Created", "Reused"]);
    expect((await m.call("create_teammate", { ...role, prompt: "Different" })).isError).toBe(true);
    const act = async (action: string, args = {}) => {
      const r = await m.call("manage_teammate", { action, ...args });
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text);
    };
    expect((await act("list")).teammates.some((t: any) => t.name === name)).toBe(true);
    expect((await m.call("manage_teammate", { action: "edit", name: "absent", settings: { prompt: "test" } })).isError).toBe(true);
    expect((await act("edit", { name, settings: { does: "Reads colors", lead: true, provider: "codex" } })).lead).toBe(true);
    await act("avatar", { name, animal: "owl", tile: "coral" });
    await act("rename", { name, newName: "contrast" });
    const looks = async () => (await d.api("GET", "/api/avatars")).data;
    expect((await looks())[name]).toBeUndefined();
    expect((await looks()).contrast).toMatchObject({ animal: "owl", tile: "coral" });
    await act("avatar", { name: "contrast" });
    expect((await looks()).contrast).toBeUndefined();
    const who = { name: "contrast" };
    await act("now", who);
    expect(await act("avatar", { ...who, animal: "fox", tile: "teal" })).toMatchObject({ animal: "fox", tile: "teal" });
    await act("gallery");
    const line = await act("remember", { ...who, line: { text: "Use dark mode." } });
    const edited = await act("edit_memory", { ...who, id: line.id, line: { text: "Use light mode." } });
    expect(JSON.stringify(await act("memory", who))).toContain("Use light mode.");
    await act("forget", { ...who, id: edited.id });
    await act("handover", who);
    const removed = await act("delete", { ...who, takers: {} });
    expect((await looks()).contrast).toBeUndefined();
    await act("undo_delete", { id: removed.deleted.id });
    await act("default", { ...who, scope: "board" });
    expect((await m.call("manage_teammate", { action: "jobs", jobs: { small: "contrast" } })).isError).toBe(true);
    await act("edit", { ...who, settings: { provider: "claude" } });
    await act("jobs", { jobs: { small: "contrast" }, scope: "board" });
    await act("add_gallery", { name: "reviewer" });
    const second = await startMcp(d);
    try {
      const [local, global] = await Promise.all([
        m.call("create_teammate", { ...role, name: "shared" }),
        second.call("create_teammate", { name: "shared", prompt: "Other role", scope: "global" }),
      ]);
      expect([local, global].filter(r => !r.isError)).toHaveLength(1);
      const [added, renamed] = await Promise.all([
        m.call("create_teammate", { ...role, name: "new-role" }),
        second.call("manage_teammate", { action: "rename", name: "reviewer", newName: "auditor" }),
      ]);
      expect(added.isError || renamed.isError).toBe(false);
      const file = d.home + "/profiles/team/huddle-presets.json";
      const names = (await Bun.file(file).json()).map((r: any) => r.name);
      expect(names).toContain("new-role");
      expect(names).toContain("auditor");
      await Bun.write(file, "[broken");
      expect((await create()).isError).toBe(true);
      expect((await m.call("manage_teammate", { action: "edit", name: "contrast", settings: { lead: false } })).isError).toBe(true);
      expect(await Bun.file(file).text()).toBe("[broken");
    } finally {
      await second.close();
    }
  } finally {
    await m.close();
    await d.stop();
  }
}, 60000);

test("standalone first setup and explicit handover of a default and job", async () => {
  const d = await startDaemon();
  const m = await startMcp(d);
  try {
    await d.api("POST", "/api/profiles", { name: "Team", path: d.project });
    const act = async (action: string, args = {}) => {
      const r = await m.call("manage_teammate", { action, ...args });
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text);
    };
    await act("first", { ai: "claude", name: "Guide" });
    expect((await act("settings", { name: "guide" })).name).toBe("guide");
    expect((await m.call("manage_teammate", { action: "first", ai: "codex" })).isError).toBe(true);
    const who = { name: "helper" };
    expect((await m.call("create_teammate", { ...who, provider: "claude", prompt: "Help." })).isError).toBe(false);
    await act("default", who);
    await act("jobs", { jobs: { small: "helper" }, scope: "board" });
    const h = await act("handover", who);
    expect(h.jobs.length).toBeGreaterThan(0);
    expect((await m.call("manage_teammate", { action: "delete", ...who })).isError).toBe(true);
    const takers = Object.fromEntries(h.jobs.map((job: any) => [job.key, "guide"]));
    const removed = await act("delete", { ...who, takers, default: "guide" });
    expect(removed.deleted.moved.jobs).toBeGreaterThan(0);
    await act("undo_delete", { id: removed.deleted.id });
    expect((await act("handover", who)).jobs).toEqual(h.jobs);
  } finally {
    await m.close();
    await d.stop();
  }
}, 60000);

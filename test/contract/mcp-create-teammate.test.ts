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
    const race = await Promise.all([make(quick, "Same Name", "First"), make(chat, "same-name", "Second")]);
    expect(race.filter(r => !r.isError)).toHaveLength(1);
    for (const name of ["sum-check", "everywhere", "main", "codex", "reviewer"]) {
      expect((await make(chat, name)).isError).toBe(true);
    }
    expect((await chat.call(tool, { ...role, name: "invalid", model: "opus" })).isError).toBe(true);
    for (const env of [{ CKANBAN_TICKET: ticketEnv.CKANBAN_TICKET }, { ...ticketEnv, CKANBAN_HUDDLE_AGENT: "h/a" },
      { ...quickEnv, CKANBAN_TEAM_TOKEN: ticketEnv.CKANBAN_TEAM_TOKEN }, { CKANBAN_ASK: "team/t/pass" }]) {
      expect((await make(await connect(env), "forbidden")).isError).toBe(true);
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

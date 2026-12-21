import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_CLAUDE, until } from "./daemon";
import { defaultId, startRoomDaemon as startDaemon } from "./huddle-bots";
import { parseTicketFile } from "./files";
import { phone, writeRemoteJson } from "./phone";

test("stale chat and browser edits stay locked through pause until the provider exits", async () => {
  // Hold the fake provider open after SIGTERM so the stopping window is observable.
  const d = await startDaemon({ stubs: { claude: `#!${process.execPath}
    if (!process.argv.includes("--input-format")) {
      const p = Bun.spawnSync([process.execPath, ${JSON.stringify(FAKE_CLAUDE)}, ...process.argv.slice(2)], { stdout: "inherit" });
      process.exit(p.exitCode);
    }
    const fs = require("node:fs");
    const mark = name => fs.writeFileSync(process.env.CKANBAN_HOME + "/" + name, "");
    process.on("SIGTERM", () => mark("stopping"));
    mark("working");
    setInterval(() => { if (fs.existsSync(process.env.CKANBAN_HOME + "/exit")) process.exit(0); }, 25);
  ` } });
  try {
    writeRemoteJson(d.home, true);
    await d.api("POST", "/api/profiles", { name: "Lock", path: d.project });
    const base = "/api/profiles/lock/tickets";
    const { id } = (await d.api("POST", base, { teammate: defaultId, title: "Lock settings", provider: "claude" })).data;
    const path = `${base}/${id}`;
    const chat = (text: string) => d.api("POST", path + "/chat", { text });
    const patch = (body: object) => phone(d, "PATCH", path, body);
    const saved = () => {
      const file = join(d.home, "profiles", "lock", "tickets", id, "ticket.md");
      const { model, effort, ultracode, chrome, browsers, title } = parseTicketFile(readFileSync(file, "utf8")).meta;
      return { model, effort, ultracode, chrome, browsers, title };
    };
    const stale = { browsers: [], title: "Stale edit" };
    expect((await patch({ model: "opus", effort: "high", ultracode: false, browsers: [{ kind: "any" }] })).status).toBe(200);
    expect((await chat("Start work")).status).toBe(202);
    expect(saved().browsers).toEqual([{ kind: "any" }]);
    for (const phase of ["working", "stopping"]) {
      if (phase === "stopping") expect((await d.api("POST", path + "/desk/pause", {})).status).toBe(202);
      await until(() => existsSync(join(d.home, phase)) || null, 15_000, phase);
      const before = saved();
      expect((await chat("/model")).data.notice).toContain("This ticket uses");
      expect((await chat("/effort")).data.notice).toContain("This ticket uses");
      const changes = ["/model sonnet", "/model reset", "/model default", "/effort low", "/effort ultracode on", "/effort ultracode off", "/effort reset", "/effort default"];
      const check = (name: string, status: number) => {
        expect(status, `${phase} ${name}`).toBe(409);
        expect(saved(), `${phase} ${name}`).toEqual(before);
      };
      for (const cmd of changes) check(cmd, (await chat(cmd)).status);
      check("browsers", (await patch(stale)).status);
      check("chrome", (await patch({ chrome: null })).status);
      expect((await d.api("GET", path)).data.running).toBe(true);
      if (phase === "working") {
        expect((await d.api("PATCH", path, { browsers: [] })).status).toBe(403);
        expect((await patch({ title: "New title" })).status).toBe(200);
        expect((await chat("An ordinary message")).status).toBe(202);
      }
    }
    writeFileSync(join(d.home, "exit"), "");
    await until(async () => !(await d.api("GET", path)).data.running || null, 15_000, "pause");
    expect((await patch({ chrome: null })).status).toBe(200);
    expect(saved().browsers ?? null).toBeNull();
    expect((await patch({ browsers: [{ kind: "any" }] })).status).toBe(200);
    expect(saved().browsers).toEqual([{ kind: "any" }]);
    expect((await chat("/model sonnet")).status).toBe(202);
    expect((await chat("/effort low")).status).toBe(202);
    // Ultracode is the board's: /effort ultracode leaves the ticket as it was and says so.
    const ultra = await chat("/effort ultracode on");
    expect(ultra.status).toBe(202);
    expect(ultra.data.notice).toContain("Ultracode is a board setting");
    expect(saved()).toMatchObject({ model: "sonnet", effort: "low", ultracode: false });
    expect((await chat("/model default")).status).toBe(202);
    expect((await chat("/effort reset")).status).toBe(202);
    const reset = saved();
    expect([reset.model, reset.effort, reset.ultracode].every(v => v == null)).toBe(true);
    expect((await d.api("GET", path)).data.running).toBe(false);
  } finally {
    writeFileSync(join(d.home, "exit"), "");
    await d.stop();
  }
}, 60_000);
